const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const DB_FILE = path.join(__dirname, "db.json");
const PLAN_QUOTA = { Free: 200, Premium: 1000, "Ultra Premium": 5000 };
const COVER_IMG = path.join(__dirname, "cover.jpg");

if (!fs.existsSync(COVER_IMG)) {
  spawn("ffmpeg", [
    "-y", "-f", "lavfi", "-i", "color=c=#0f293a:s=1280x720:d=1",
    "-frames:v", "1", COVER_IMG
  ]);
}

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users: {} }, null, 2));
  }
  return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
}

function saveDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

const activeProcs = {};
function getProcs(stId) {
  if (!activeProcs[stId]) activeProcs[stId] = {};
  return activeProcs[stId];
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, "uploads")),
  filename: (req, file, cb) => {
    const safe = Date.now() + "-" + file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, safe);
  }
});
const upload = multer({ storage });

function startStationAutoDJ(station) {
  stopStationAutoDJ(station.id);
  if (!station.tracks || station.tracks.length === 0) return;

  const listPath = path.join(__dirname, `playlist_${station.id}.txt`);
  const lines = station.tracks
    .filter(t => t.localPath && fs.existsSync(t.localPath))
    .map(t => `file '${t.localPath.replace(/'/g, "'\\''")}'`);

  if (!lines.length) return;
  fs.writeFileSync(listPath, lines.join("\n"));

  const icecastUrl = `icecast://source:${station.sourcePass}@127.0.0.1:${station.icecastPort}${station.mountpoint}`;
  const ff = spawn("ffmpeg", [
    "-re",
    "-stream_loop", "-1",
    "-f", "concat",
    "-safe", "0",
    "-i", listPath,
    "-c:a", "libmp3lame",
    "-b:a", "128k",
    "-ar", "44100",
    "-content_type", "audio/mpeg",
    "-f", "mp3",
    icecastUrl
  ]);

  ff.stderr.on("data", () => {});
  ff.on("close", () => delete getProcs(station.id).autodjProc);
  getProcs(station.id).autodjProc = ff;
}

function stopStationAutoDJ(stationId) {
  const p = getProcs(stationId);
  if (p.autodjProc) {
    p.autodjProc.kill("SIGKILL");
    delete p.autodjProc;
  }
}

function startSocialRelay(station, platform) {
  stopSocialRelay(station.id, platform);
  const relay = station.relay || {};
  const targetUrl =
    platform === "facebook"
      ? `${relay.fbRtmp}${relay.fbKey}`
      : `${relay.ytRtmp}/${relay.ytKey}`;

  if (!targetUrl || targetUrl.endsWith("/")) return;

  const localStream = `http://127.0.0.1:${station.icecastPort}${station.mountpoint}`;
  const ff = spawn("ffmpeg", [
    "-re",
    "-loop", "1",
    "-i", COVER_IMG,
    "-i", localStream,
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-tune", "stillimage",
    "-pix_fmt", "yuv420p",
    "-r", "24",
    "-g", "48",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ar", "44100",
    "-f", "flv",
    targetUrl
  ]);

  ff.stderr.on("data", () => {});
  ff.on("close", () => {
    if (platform === "facebook") delete getProcs(station.id).fbProc;
    if (platform === "youtube") delete getProcs(station.id).ytProc;
  });

  if (platform === "facebook") getProcs(station.id).fbProc = ff;
  if (platform === "youtube") getProcs(station.id).ytProc = ff;
}

function stopSocialRelay(stationId, platform) {
  const p = getProcs(stationId);
  if (platform === "facebook" && p.fbProc) {
    p.fbProc.kill("SIGKILL");
    delete p.fbProc;
  }
  if (platform === "youtube" && p.ytProc) {
    p.ytProc.kill("SIGKILL");
    delete p.ytProc;
  }
}

app.post("/api/auth/signup", (req, res) => {
  const { email, password, plan } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email & password required" });
  const db = loadDB();
  const key = email.trim().toLowerCase();
  if (db.users[key]) return res.status(400).json({ error: "Account already exists" });

  const rand = crypto.randomBytes(3).toString("hex");
  const st1 = {
    id: "stationa_1",
    name: "Main 24/7 Radio",
    icecastPort: 8000,
    shoutcastPort: 8002,
    mountpoint: "/stationa_1",
    sourcePass: "src_" + rand,
    adminPass: "adm_" + rand,
    isRunning: true,
    anchorTime: Date.now(),
    tracks: [],
    relay: {
      fbEnabled: false,
      fbRtmp: "rtmps://live-api-s.facebook.com:443/rtmp/",
      fbKey: "",
      ytEnabled: false,
      ytRtmp: "rtmp://a.rtmp.youtube.com/live2",
      ytKey: ""
    }
  };

  db.users[key] = {
    email: key,
    password,
    plan: PLAN_QUOTA[plan] ? plan : "Free",
    stations: [st1]
  };
  saveDB(db);
  res.json({ user: db.users[key] });
});

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body;
  const db = loadDB();
  const u = db.users[(email || "").trim().toLowerCase()];
  if (!u || u.password !== password) return res.status(401).json({ error: "Invalid credentials" });
  res.json({ user: u });
});

app.post("/api/stations", (req, res) => {
  const { email, name, slug } = req.body;
  const db = loadDB();
  const u = db.users[(email || "").toLowerCase()];
  if (!u) return res.status(404).json({ error: "User not found" });

  const idx = u.stations.length;
  const clean = (slug || name || `radio${idx + 1}`).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 14) || `radio${idx + 1}`;
  const id = `${clean}_${idx + 1}`;
  const rand = crypto.randomBytes(3).toString("hex");

  const st = {
    id,
    name: name || `Radio ${idx + 1}`,
    icecastPort: 8000 + idx * 10,
    shoutcastPort: 8002 + idx * 10,
    mountpoint: "/" + id,
    sourcePass: "src_" + rand,
    adminPass: "adm_" + rand,
    isRunning: true,
    anchorTime: Date.now(),
    tracks: [],
    relay: {
      fbEnabled: false,
      fbRtmp: "rtmps://live-api-s.facebook.com:443/rtmp/",
      fbKey: "",
      ytEnabled: false,
      ytRtmp: "rtmp://a.rtmp.youtube.com/live2",
      ytKey: ""
    }
  };

  u.stations.push(st);
  saveDB(db);
  res.json({ user: u, station: st });
});

app.post("/api/stations/:stId/upload", upload.array("mp3files", 50), (req, res) => {
  const { email } = req.body;
  const db = loadDB();
  const u = db.users[(email || "").toLowerCase()];
  if (!u) return res.status(404).json({ error: "User not found" });

  const maxQuota = PLAN_QUOTA[u.plan] || 200;
  const st = u.stations.find(s => s.id === req.params.stId);
  if (!st) return res.status(404).json({ error: "Station not found" });

  for (const file of req.files || []) {
    if (u.stations.reduce((s, x) => s + x.tracks.length, 0) >= maxQuota) break;
    st.tracks.push({
      id: "trk-" + Date.now() + "-" + crypto.randomBytes(2).toString("hex"),
      title: file.originalname.replace(/\.mp3$/i, ""),
      url: `/uploads/${file.filename}`,
      localPath: file.path,
      duration: 180
    });
  }

  saveDB(db);
  if (st.isRunning) startStationAutoDJ(st);
  res.json({ user: u });
});

app.post("/api/stations/:stId/control", (req, res) => {
  const { email, action } = req.body;
  const db = loadDB();
  const u = db.users[(email || "").toLowerCase()];
  const st = u?.stations.find(s => s.id === req.params.stId);
  if (!st) return res.status(404).json({ error: "Station not found" });

  if (action === "start") {
    st.isRunning = true;
    startStationAutoDJ(st);
  } else if (action === "stop") {
    st.isRunning = false;
    stopStationAutoDJ(st.id);
    stopSocialRelay(st.id, "facebook");
    stopSocialRelay(st.id, "youtube");
  } else if (action === "regen") {
    const rand = crypto.randomBytes(3).toString("hex");
    st.sourcePass = "src_" + rand;
    st.adminPass = "adm_" + rand;
  }

  saveDB(db);
  res.json({ user: u });
});

app.post("/api/stations/:stId/relay", (req, res) => {
  const { email, fbEnabled, fbRtmp, fbKey, ytEnabled, ytRtmp, ytKey } = req.body;
  const db = loadDB();
  const u = db.users[(email || "").toLowerCase()];
  const st = u?.stations.find(s => s.id === req.params.stId);
  if (!st) return res.status(404).json({ error: "Station not found" });

  st.relay = {
    fbEnabled: Boolean(fbEnabled),
    fbRtmp: fbRtmp || "rtmps://live-api-s.facebook.com:443/rtmp/",
    fbKey: fbKey || "",
    ytEnabled: Boolean(ytEnabled),
    ytRtmp: ytRtmp || "rtmp://a.rtmp.youtube.com/live2",
    ytKey: ytKey || ""
  };

  if (st.relay.fbEnabled && st.relay.fbKey) startSocialRelay(st, "facebook");
  else stopSocialRelay(st.id, "facebook");

  if (st.relay.ytEnabled && st.relay.ytKey) startSocialRelay(st, "youtube");
  else stopSocialRelay(st.id, "youtube");

  saveDB(db);
  res.json({ user: u });
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`SonicPanel Broadcast Server running on http://0.0.0.0:${PORT}`);
});
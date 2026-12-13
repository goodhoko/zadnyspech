// `{% asset_video file.mp4 "fallback text" %}`
//
// Transcodes a post-asset video into web friendly H.264 MP4 renditions: one at
// the source resolution and, when the source is larger than Full HD, another at
// 1080p. Renditions are cached in `.video_cache/` so each video is encoded only
// once. Renditions are published from the PostAsset model (like Hexo's own
// asset generator), so they don't depend on posts being re-rendered. Original
// video files are not published.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");

// Bump to force re-encoding of everything after changing the encode settings.
const SETTINGS_VERSION = 2;
const FULL_HD = 1080;
const CACHE_DIR = path.join(hexo.base_dir, ".video_cache");

// Bitrate caps in kbit/s by frame size, at 30 and 60 fps. Roughly YouTube's
// streaming bitrates with some headroom for H.264. CRF still sets the quality,
// so simple footage comes out below the cap.
const MAXRATE = [
  { pixels: 1280 * 720, fps30: 2500, fps60: 4000 },
  { pixels: 1920 * 1080, fps30: 4500, fps60: 7000 },
  { pixels: 3840 * 2160, fps30: 17000, fps60: 25000 },
];

const VIDEO_EXT = /\.(mp4|m4v|mov|webm)$/i;

// Cache key → pending probe. Posts render concurrently and the generator needs
// the same plan, so this makes each video version probed only once per process.
const plans = new Map();

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === "ENOENT") {
          err = new Error(`asset_video: \`${cmd}\` not found on PATH`);
        } else {
          err.message += `\n${stderr}`;
        }
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

async function probe(file) {
  const out = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height,avg_frame_rate",
    "-of",
    "json",
    file,
  ]);
  const { width, height, avg_frame_rate } = JSON.parse(out).streams[0];
  const [num, den] = avg_frame_rate.split("/").map(Number);
  return { width, height, fps: den ? num / den : 30 };
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

// Bitrate cap for a frame size and frame rate, interpolated between the
// MAXRATE anchors (scaled linearly below 720p, extrapolated above 2160p).
function maxrateFor(pixels, fps) {
  const t = Math.min(Math.max((fps - 30) / 30, 0), 1);
  const rates = MAXRATE.map((r) => ({
    pixels: r.pixels,
    kbps: lerp(r.fps30, r.fps60, t),
  }));
  if (pixels <= rates[0].pixels) {
    return Math.round((rates[0].kbps * pixels) / rates[0].pixels);
  }
  let i = 1;
  while (i < rates.length - 1 && pixels > rates[i].pixels) i++;
  const lo = rates[i - 1];
  const hi = rates[i];
  return Math.round(
    lerp(lo.kbps, hi.kbps, (pixels - lo.pixels) / (hi.pixels - lo.pixels)),
  );
}

function encode(source, target, { scaleTo: shortSide, maxrate }) {
  // Scale so the shorter side matches `shortSide`, keeping dimensions even
  // (required by yuv420p). Runs after ffmpeg's autorotate, so portrait works.
  const scale = shortSide
    ? `scale='if(gt(iw,ih),-2,${shortSide})':'if(gt(iw,ih),${shortSide},-2)'`
    : "scale=trunc(iw/2)*2:trunc(ih/2)*2";
  const tmp = `${target}.tmp.mp4`;
  const args = [
    "-nostdin",
    "-y",
    "-loglevel",
    "error",
    "-i",
    source,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    scale,
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "23",
    "-maxrate",
    `${maxrate}k`,
    "-bufsize",
    `${maxrate * 2}k`,
    "-profile:v",
    "high",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    tmp,
  ];

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", args, {
      stdio: ["ignore", "inherit", "inherit"],
    });
    ffmpeg.on("error", (err) =>
      reject(
        err.code === "ENOENT"
          ? new Error("asset_video: `ffmpeg` not found on PATH")
          : err,
      ),
    );
    ffmpeg.on("close", (code) => {
      if (code !== 0) {
        fs.rmSync(tmp, { force: true });
        return reject(
          new Error(`asset_video: ffmpeg failed (${code}) for ${source}`),
        );
      }
      fs.renameSync(tmp, target);
      resolve();
    });
  });
}

// Only called from the generator, which Hexo never runs concurrently
// (`_generate` bails while one is in progress) and which awaits each encode, so
// encodes already run one at a time and are never duplicated.
async function ensureRendition(source, variant) {
  const { cacheFile, label } = variant;
  if (fs.existsSync(cacheFile)) {
    return;
  }
  const rel = path.relative(hexo.base_dir, source);
  hexo.log.info(`asset_video: encoding ${rel} → ${label}`);
  const start = Date.now();
  await encode(source, cacheFile, variant);
  hexo.log.info(
    `asset_video: encoded ${rel} → ${label} in ${Math.round(
      (Date.now() - start) / 1000,
    )}s`,
  );
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Swaps the video source while keeping the playhead and play state.
const SWITCHER_SCRIPT = `(function (q) {
  var v = q.previousElementSibling.querySelector("video");
  var links = q.querySelectorAll("a");
  function mark() {
    links.forEach(function (a) {
      a.classList.toggle("active", v.currentSrc === a.href);
    });
  }
  v.addEventListener("loadedmetadata", mark);
  links.forEach(function (a) {
    a.addEventListener("click", function (e) {
      e.preventDefault();
      if (a.classList.contains("active")) return;
      var t = v.currentTime, paused = v.paused;
      v.src = a.href;
      v.addEventListener("loadedmetadata", function () {
        v.currentTime = t;
        if (!paused) v.play();
      }, { once: true });
    });
  });
})(document.currentScript.previousElementSibling);`;

// Video post assets, the same model Hexo's own asset generator publishes from.
function videoAssets() {
  return hexo
    .model("PostAsset")
    .toArray()
    .filter(
      (asset) =>
        VIDEO_EXT.test(asset.slug) && asset.path && fs.existsSync(asset.source),
    );
}

// Renditions for a source video: the source resolution, plus 1080p when the
// shorter side is larger than Full HD. Highest quality first.
function planVideo(source) {
  const stat = fs.statSync(source);
  const key = crypto
    .createHash("sha1")
    .update(
      [
        path.relative(hexo.base_dir, source),
        stat.size,
        stat.mtimeMs,
        SETTINGS_VERSION,
      ].join("\0"),
    )
    .digest("hex");

  if (!plans.has(key)) {
    const plan = probe(source).then(({ width, height, fps }) => {
      const shortSide = Math.min(width, height);
      const variants = [{ height: shortSide, scaleTo: null }];
      if (shortSide > FULL_HD) {
        variants.push({ height: FULL_HD, scaleTo: FULL_HD });
      }
      const base = path.basename(source, path.extname(source));
      return variants.map((v) => {
        const label = `${v.height}p`;
        const scale = v.height / shortSide;
        return {
          label,
          scaleTo: v.scaleTo,
          maxrate: maxrateFor(width * scale * height * scale, fps),
          name: `${base}.${label}.mp4`,
          cacheFile: path.join(CACHE_DIR, `${key}.${label}.mp4`),
        };
      });
    });
    // Forget failed probes so they're retried, e.g. on the next `hexo server` reload.
    plan.catch(() => plans.delete(key));
    plans.set(key, plan);
  }
  return plans.get(key);
}

hexo.extend.tag.register(
  "asset_video",
  async function (args) {
    const file = args[0] || "";
    const alt =
      args[1] ||
      "Čas vylézt z jeskyně a začít používat prohlížeč, kterej umí zobrazit html5 video.";

    const asset = hexo
      .model("PostAsset")
      .findOne({ post: this._id, slug: file });
    if (!asset) {
      hexo.log.warn(
        `asset_video: ${file} not found in assets of ${this.source}`,
      );
      const ext = path.extname(file).substring(1);
      return `<div class="asset"><video width="100%" controls><source src="./${file}" type="video/${ext}">${alt}</video></div>`;
    }

    const variants = await planVideo(asset.source);

    const sources = variants
      .map((v, i) => {
        // Only big or high-DPI screens get the above-Full-HD rendition by default.
        const media =
          variants.length > 1 && i === 0
            ? ` media="(min-width: 1921px), (min-width: 1280px) and (min-resolution: 2dppx)"`
            : "";
        return `<source src="./${v.name}" type="video/mp4"${media}>`;
      })
      .join("\n        ");

    let switcher = "";
    if (variants.length > 1) {
      const links = variants
        .slice()
        .reverse()
        .map((v) => `<a href="./${v.name}">${v.label}</a>`)
        .join(" · ");
      switcher = `
    <div class="video-quality">Kvalita: ${links}</div>
    <script>${SWITCHER_SCRIPT}</script>`;
    }

    return `
    <div class="asset">
      <video width="100%" controls preload="metadata">
        ${sources}
        ${escapeHtml(alt)}
      </video>
    </div>${switcher}
    `;
  },
  { async: true },
);

hexo.extend.generator.register("asset_video", async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const routes = [];
  for (const asset of videoAssets()) {
    const variants = await planVideo(asset.source);
    for (const v of variants) {
      await ensureRendition(asset.source, v);
      routes.push({
        path: path.posix.join(path.posix.dirname(asset.path), v.name),
        data: () => fs.createReadStream(v.cacheFile),
      });
    }
  }
  return routes;
});

// Only the transcoded renditions are published, not the originals.
hexo.extend.filter.register("after_generate", () => {
  for (const asset of videoAssets()) {
    hexo.route.remove(asset.path);
  }
});

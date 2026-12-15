import express from "express";
import { readFileSync, writeFileSync, renameSync, copyFileSync, existsSync, mkdirSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, extname, basename } from "path";
import { randomUUID, randomBytes, createHmac, scryptSync, timingSafeEqual } from "crypto";
import { execFile } from "child_process";
import { createRequire } from "module";
import multer from "multer";
import { createSeo } from "./seo.js";

// Load .env
const require = createRequire(import.meta.url);
try { require("dotenv").config(); } catch {}

const __dirname = dirname(fileURLToPath(import.meta.url));

// Writable data lives in DATA_DIR, which production mounts as a Docker volume so
// admin edits survive redeploys. SEED_DIR holds the copies baked into the image;
// any file missing from DATA_DIR is seeded from there on boot, so a brand-new
// empty volume comes up with content instead of an empty site.
const DATA_DIR = process.env.DATA_DIR || join(__dirname, "data");
const SEED_DIR = process.env.SEED_DIR || join(__dirname, "data");

const THERAPISTS_FILE       = join(DATA_DIR, "therapists.json");                // unified, has .sites[]
const SITE_CONTENT_FILE     = join(DATA_DIR, "site-content.json");
const SOCIAL_POSTS_FILE     = join(DATA_DIR, "social-posts.json");
const GELLERT_SOCIAL_POSTS_FILE = join(DATA_DIR, "gellert-social-posts.json");
const UPLOADS_DIR           = join(DATA_DIR, "uploads");

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
if (!existsSync(UPLOADS_DIR)) mkdirSync(UPLOADS_DIR, { recursive: true });

if (SEED_DIR !== DATA_DIR) {
  for (const file of [THERAPISTS_FILE, SITE_CONTENT_FILE, SOCIAL_POSTS_FILE, GELLERT_SOCIAL_POSTS_FILE]) {
    const seed = join(SEED_DIR, basename(file));
    if (!existsSync(file) && existsSync(seed)) {
      copyFileSync(seed, file);
      console.log(`Seeded ${basename(file)} from image defaults`);
    }
  }
}

const app = express();
app.use(express.json({ limit: "2mb" }));

// Serve user-uploaded media (volume-backed)
app.use("/uploads", express.static(UPLOADS_DIR, { maxAge: "30d" }));

// Multer: store uploads in /app/data/uploads with a uuid + original ext
const ALLOWED_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const safeExt = (extname(file.originalname) || "").toLowerCase().replace(/[^.\w]/g, "").slice(0, 10) || ".bin";
      cb(null, `${randomUUID()}${safeExt}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024 }, // 8MB
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME.has(file.mimetype)) return cb(new Error("Unsupported file type"));
    cb(null, true);
  },
});

// --- Auth: admin password (admin UI + every /api/admin route) ---
// Same protection an Apache .htaccess/.htpasswd pair gives: the browser shows its
// native username/password dialog and nothing behind it loads until you pass.
// Express serves this app rather than Apache, so the check lives here — an
// .htaccess file would simply be ignored.
//
// Configure via .env:  ADMIN_USER, ADMIN_PASSWORD_HASH (see scripts/hash-admin-password.mjs).
// A reverse proxy injecting x-forwarded-user still counts as authenticated, so
// putting Cloudflare Access in front later changes nothing here.
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_REALM = "Rendelo Admin";
const SESSION_COOKIE = "ipp_admin";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  ADMIN_PASSWORD_HASH ||
  ADMIN_PASSWORD ||
  randomBytes(32).toString("hex");

const authConfigured = Boolean(ADMIN_PASSWORD_HASH || ADMIN_PASSWORD);
// Fail closed: without a configured password the admin is locked in production
// rather than left open. The public site keeps serving either way.
const devBypass = !authConfigured && process.env.NODE_ENV !== "production";

if (!authConfigured) {
  console.warn(
    process.env.NODE_ENV === "production"
      ? "ADMIN_PASSWORD_HASH is not set — the admin is locked. Set it to regain access."
      : "ADMIN_PASSWORD_HASH is not set — admin auth bypassed for local development only.",
  );
}

function equals(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Hash format: scrypt:<saltHex>:<keyHex>
// Deliberately ":"-separated, not "$": the hash is passed through docker-compose
// environment interpolation, which would try to expand a "$" as a variable.
// "$" is still accepted so an already-generated hash keeps working.
function verifyPassword(plain) {
  if (ADMIN_PASSWORD_HASH) {
    const [scheme, saltHex, keyHex] = ADMIN_PASSWORD_HASH.split(/[:$]/);
    if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
    const expected = Buffer.from(keyHex, "hex");
    try {
      return equals(expected, scryptSync(plain, Buffer.from(saltHex, "hex"), expected.length));
    } catch {
      return false;
    }
  }
  return ADMIN_PASSWORD ? equals(ADMIN_PASSWORD, plain) : false;
}

function checkBasicAuth(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf-8");
  const sep = decoded.indexOf(":");
  if (sep === -1) return false;
  return decoded.slice(0, sep) === ADMIN_USER && verifyPassword(decoded.slice(sep + 1));
}

// Short-lived signed cookie so the browser only prompts once per session, and so
// the SPA's fetch() calls to /api/admin/* stay authenticated without relying on
// browsers replaying Basic credentials onto a sibling path.
function signSession() {
  const payload = Buffer.from(
    JSON.stringify({ user: ADMIN_USER, exp: Date.now() + SESSION_TTL_MS }),
  ).toString("base64url");
  const sig = createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySession(value) {
  if (!value) return false;
  const [payload, sig] = value.split(".");
  if (!payload || !sig) return false;
  if (!equals(createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url"), sig)) return false;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")).exp > Date.now();
  } catch {
    return false;
  }
}

function readCookie(req, name) {
  const match = (req.headers.cookie || "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : "";
}

function isAuthenticated(req) {
  if (req.headers["x-forwarded-user"] || req.headers["x-forwarded-preferred-username"]) return true;
  if (!authConfigured) return false;
  return verifySession(readCookie(req, SESSION_COOKIE)) || checkBasicAuth(req);
}

function challenge(res) {
  res.set("WWW-Authenticate", `Basic realm="${ADMIN_REALM}", charset="UTF-8"`);
}

function requireAuth(req, res, next) {
  if (isAuthenticated(req) || devBypass) return next();
  challenge(res);
  return res.status(401).json({ error: "Unauthorized" });
}

function issueSession(req, res) {
  res.cookie(SESSION_COOKIE, signSession(), {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure || req.headers["x-forwarded-proto"] === "https",
    maxAge: SESSION_TTL_MS,
    path: "/",
  });
}

// --- Auth: agent key (social agent POST) ---
function requireAgentKey(req, res, next) {
  const secret = process.env.AGENT_SECRET || "dev-secret";
  if (req.headers["x-agent-key"] !== secret)
    return res.status(401).json({ error: "Unauthorized" });
  next();
}

// --- Version endpoint ---
app.get("/api/version", (_req, res) => {
  res.json({ version: process.env.BUILD_VERSION || "dev" });
});

// --- Search engines & AI crawlers (see seo.js) ---
// Public origins used in canonicals, sitemaps and structured data. Gellérthegyi
// pages are served under /gellert on this host; until its own domain points at
// this app they canonicalise here rather than to a site that serves other pages.
const ZUGLO_ORIGIN = (process.env.ZUGLO_ORIGIN || "https://zugloirendelo.hu").replace(/\/+$/, "");
const GELLERT_ORIGIN = (process.env.GELLERT_ORIGIN || ZUGLO_ORIGIN).replace(/\/+$/, "");
const SITE_DEFAULTS_FILE = join(__dirname, "src", "content", "site-defaults.json");

const DIST_DIR = join(__dirname, "dist");
const seo = createSeo({
  distDir: DIST_DIR,
  defaults: JSON.parse(readFileSync(SITE_DEFAULTS_FILE, "utf-8")),
  readTherapists: () => readJSON(THERAPISTS_FILE),
  readSiteContent: () => readJSONObject(SITE_CONTENT_FILE),
  dataFiles: [THERAPISTS_FILE, SITE_CONTENT_FILE],
  zugloOrigin: ZUGLO_ORIGIN,
  gellertOrigin: GELLERT_ORIGIN,
});

app.get("/robots.txt", seo.robots);
app.get("/sitemap.xml", seo.zugloSitemap);
app.get("/gellert/sitemap.xml", seo.gellertSitemap);
app.get("/llms.txt", seo.zugloLlms);
app.get("/gellert/llms.txt", seo.gellertLlms);

// --- Serve Vite build output in production ---
// index:false so "/" and "/gellert/" go through the page renderer instead of
// being answered with the bare SPA shell.
if (existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, { index: false }));
}

// --- Generic helpers ---
function readJSON(file) {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf-8"));
}
function readJSONObject(file) {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf-8"));
}
// Write via a temp file + rename so an interrupted write can never leave a
// half-written (unparseable) JSON file behind on the volume.
function writeJSON(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, file);
}

// ─── Site content (editable homepage strings) ────────────────────────────────
app.get("/api/site-content", (_req, res) => {
  res.json(readJSONObject(SITE_CONTENT_FILE));
});

app.put("/api/admin/site-content", requireAuth, (req, res) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ error: "Body must be a JSON object" });
  }
  writeJSON(SITE_CONTENT_FILE, req.body);
  res.json(req.body);
});

// ─── File upload (admin) ─────────────────────────────────────────────────────
app.post(
  "/api/admin/upload",
  requireAuth,
  (req, res, next) => upload.single("file")(req, res, (err) => err ? res.status(400).json({ error: err.message }) : next()),
  (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    res.status(201).json({ url: `/uploads/${req.file.filename}`, size: req.file.size, mime: req.file.mimetype });
  },
);

// ─── Therapists (unified store, filtered by site) ────────────────────────────

function makeTherapistRoutes(router, siteKey) {
  // GET all for this site (public)
  router.get("/therapists", (_req, res) => {
    const all = readJSON(THERAPISTS_FILE);
    res.json(all.filter((t) => (t.sites || []).includes(siteKey)));
  });

  // GET single (public — any site can fetch by slug)
  router.get("/therapists/:slug", (req, res) => {
    const therapist = readJSON(THERAPISTS_FILE).find((t) => t.slug === req.params.slug);
    if (!therapist) return res.status(404).json({ error: "Therapist not found" });
    res.json(therapist);
  });
}

makeTherapistRoutes(app.route ? { get: (...a) => app.get(...a) } : app, "zuglo");

// Zugló public routes use /api prefix (already on app)
app.get("/api/therapists", (_req, res) => {
  res.json(readJSON(THERAPISTS_FILE).filter((t) => (t.sites || []).includes("zuglo")));
});
app.get("/api/therapists/:slug", (req, res) => {
  const t = readJSON(THERAPISTS_FILE).find((t) => t.slug === req.params.slug);
  if (!t) return res.status(404).json({ error: "Therapist not found" });
  res.json(t);
});

// Gellérthegyi public routes
app.get("/api/gellert/therapists", (_req, res) => {
  res.json(readJSON(THERAPISTS_FILE).filter((t) => (t.sites || []).includes("gellert")));
});
app.get("/api/gellert/therapists/:slug", (req, res) => {
  const t = readJSON(THERAPISTS_FILE).find((t) => t.slug === req.params.slug);
  if (!t) return res.status(404).json({ error: "Therapist not found" });
  res.json(t);
});

// Admin: all therapists regardless of site (CRUD)
app.get("/api/admin/therapists", requireAuth, (_req, res) => {
  res.json(readJSON(THERAPISTS_FILE));
});

app.post("/api/admin/therapists", requireAuth, (req, res) => {
  const therapists = readJSON(THERAPISTS_FILE);
  const { slug, name } = req.body;
  if (!slug || !name) return res.status(400).json({ error: "slug and name are required" });
  if (therapists.find((t) => t.slug === slug))
    return res.status(409).json({ error: "Slug already exists" });
  const therapist = {
    slug, name,
    title: req.body.title || "", image: req.body.image || "",
    description: req.body.description || "", specialties: req.body.specialties || "",
    education: req.body.education || "", email: req.body.email || "",
    phone: req.body.phone || "", hours: req.body.hours || "",
    audience: req.body.audience || "adult",
    sites: req.body.sites || ["zuglo"],
  };
  therapists.push(therapist);
  writeJSON(THERAPISTS_FILE, therapists);
  res.status(201).json(therapist);
});

app.put("/api/admin/therapists/:slug", requireAuth, (req, res) => {
  const therapists = readJSON(THERAPISTS_FILE);
  const idx = therapists.findIndex((t) => t.slug === req.params.slug);
  if (idx === -1) return res.status(404).json({ error: "Therapist not found" });
  therapists[idx] = { ...therapists[idx], ...req.body, slug: req.params.slug };
  writeJSON(THERAPISTS_FILE, therapists);
  res.json(therapists[idx]);
});

app.delete("/api/admin/therapists/:slug", requireAuth, (req, res) => {
  const therapists = readJSON(THERAPISTS_FILE);
  const idx = therapists.findIndex((t) => t.slug === req.params.slug);
  if (idx === -1) return res.status(404).json({ error: "Therapist not found" });
  therapists.splice(idx, 1);
  writeJSON(THERAPISTS_FILE, therapists);
  res.status(204).end();
});

// ─── Social Posts ─────────────────────────────────────────────────────────────

// GET /api/social-posts?status=pending
app.get("/api/social-posts", (_req, res) => {
  let posts = readJSON(SOCIAL_POSTS_FILE);
  const { status } = _req.query;
  if (status) posts = posts.filter((p) => p.status === status);
  res.json(posts.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)));
});

// POST /api/social-posts — agent submits a new proposal
app.post("/api/social-posts", requireAgentKey, (req, res) => {
  const posts = readJSON(SOCIAL_POSTS_FILE);
  const post = {
    id: randomUUID(),
    created_at: new Date().toISOString(),
    type: req.body.type || "research",
    topic: req.body.topic || "",
    sources: req.body.sources || [],
    fb_caption: req.body.fb_caption || "",
    ig_caption: req.body.ig_caption || "",
    hashtags: req.body.hashtags || [],
    image_prompt: req.body.image_prompt || "",
    status: "pending",
    posted_fb_at: null,
    posted_ig_at: null,
  };
  posts.unshift(post);
  writeJSON(SOCIAL_POSTS_FILE, posts);
  res.status(201).json(post);
});

// PUT /api/social-posts/:id — edit caption/hashtags
app.put("/api/social-posts/:id", requireAuth, (req, res) => {
  const posts = readJSON(SOCIAL_POSTS_FILE);
  const idx = posts.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found" });
  const allowed = ["fb_caption", "ig_caption", "hashtags", "image_prompt", "topic", "status"];
  for (const key of allowed) {
    if (req.body[key] !== undefined) posts[idx][key] = req.body[key];
  }
  writeJSON(SOCIAL_POSTS_FILE, posts);
  res.json(posts[idx]);
});

// DELETE /api/social-posts/:id
app.delete("/api/social-posts/:id", requireAuth, (req, res) => {
  const posts = readJSON(SOCIAL_POSTS_FILE);
  const idx = posts.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found" });
  posts.splice(idx, 1);
  writeJSON(SOCIAL_POSTS_FILE, posts);
  res.status(204).end();
});

// POST /api/social-posts/:id/post — publish to Facebook and/or Instagram
app.post("/api/social-posts/:id/post", requireAuth, async (req, res) => {
  const posts = readJSON(SOCIAL_POSTS_FILE);
  const idx = posts.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found" });

  const post = posts[idx];
  const { platforms = ["facebook", "instagram"] } = req.body;
  const results = { facebook: null, instagram: null, errors: [] };

  // ── Facebook ──────────────────────────────────────────────────────────────
  if (platforms.includes("facebook") && process.env.FB_PAGE_ACCESS_TOKEN && process.env.FB_PAGE_ID) {
    try {
      const fbText = `${post.fb_caption}\n\n${post.hashtags.join(" ")}`;
      const fbRes = await fetch(
        `https://graph.facebook.com/v21.0/${process.env.FB_PAGE_ID}/feed`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: fbText,
            access_token: process.env.FB_PAGE_ACCESS_TOKEN,
          }),
        }
      );
      const fbData = await fbRes.json();
      if (fbData.id) {
        results.facebook = fbData.id;
        posts[idx].posted_fb_at = new Date().toISOString();
      } else {
        results.errors.push(`Facebook: ${fbData.error?.message || "Unknown error"}`);
      }
    } catch (e) {
      results.errors.push(`Facebook: ${e.message}`);
    }
  }

  // ── Instagram (requires public image URL) ─────────────────────────────────
  if (
    platforms.includes("instagram") &&
    process.env.FB_PAGE_ACCESS_TOKEN &&
    process.env.IG_BUSINESS_ACCOUNT_ID &&
    req.body.image_url
  ) {
    try {
      const igText = `${post.ig_caption}\n\n${post.hashtags.join(" ")}`;
      const igId = process.env.IG_BUSINESS_ACCOUNT_ID;
      const token = process.env.FB_PAGE_ACCESS_TOKEN;

      // Step 1: create media container
      const containerRes = await fetch(
        `https://graph.facebook.com/v21.0/${igId}/media`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            image_url: req.body.image_url,
            caption: igText,
            access_token: token,
          }),
        }
      );
      const containerData = await containerRes.json();

      if (containerData.id) {
        // Step 2: publish
        const publishRes = await fetch(
          `https://graph.facebook.com/v21.0/${igId}/media_publish`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              creation_id: containerData.id,
              access_token: token,
            }),
          }
        );
        const publishData = await publishRes.json();
        if (publishData.id) {
          results.instagram = publishData.id;
          posts[idx].posted_ig_at = new Date().toISOString();
        } else {
          results.errors.push(`Instagram publish: ${publishData.error?.message || "Unknown error"}`);
        }
      } else {
        results.errors.push(`Instagram container: ${containerData.error?.message || "Unknown error"}`);
      }
    } catch (e) {
      results.errors.push(`Instagram: ${e.message}`);
    }
  }

  // Update status
  if (results.facebook || results.instagram) {
    posts[idx].status = "posted";
  }
  writeJSON(SOCIAL_POSTS_FILE, posts);
  res.json({ post: posts[idx], results });
});

// POST /api/social-posts/generate — trigger agent manually from admin UI
app.post("/api/social-posts/generate", requireAuth, (_req, res) => {
  const agentPath = join(__dirname, "agents", "social_agent.py");
  execFile("python3", [agentPath], { timeout: 120000 }, (err, stdout, stderr) => {
    if (err) {
      console.error("Agent error:", stderr);
      return res.status(500).json({ error: "Agent failed", details: stderr });
    }
    res.json({ ok: true, output: stdout });
  });
});

// ─── Gellérthegyi social posts ────────────────────────────────────────────────

app.get("/api/gellert/social-posts", (_req, res) => {
  let posts = readJSON(GELLERT_SOCIAL_POSTS_FILE);
  const { status } = _req.query;
  if (status) posts = posts.filter((p) => p.status === status);
  res.json(posts.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)));
});

app.post("/api/gellert/social-posts", requireAgentKey, (req, res) => {
  const posts = readJSON(GELLERT_SOCIAL_POSTS_FILE);
  const post = {
    id: randomUUID(), created_at: new Date().toISOString(),
    type: req.body.type || "research", topic: req.body.topic || "",
    sources: req.body.sources || [], fb_caption: req.body.fb_caption || "",
    ig_caption: req.body.ig_caption || "", hashtags: req.body.hashtags || [],
    image_prompt: req.body.image_prompt || "",
    status: "pending", posted_fb_at: null, posted_ig_at: null,
  };
  posts.unshift(post);
  writeJSON(GELLERT_SOCIAL_POSTS_FILE, posts);
  res.status(201).json(post);
});

app.put("/api/gellert/social-posts/:id", requireAuth, (req, res) => {
  const posts = readJSON(GELLERT_SOCIAL_POSTS_FILE);
  const idx = posts.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found" });
  posts[idx] = { ...posts[idx], ...req.body, id: req.params.id };
  writeJSON(GELLERT_SOCIAL_POSTS_FILE, posts);
  res.json(posts[idx]);
});

app.delete("/api/gellert/social-posts/:id", requireAuth, (req, res) => {
  const posts = readJSON(GELLERT_SOCIAL_POSTS_FILE);
  const idx = posts.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found" });
  posts.splice(idx, 1);
  writeJSON(GELLERT_SOCIAL_POSTS_FILE, posts);
  res.status(204).end();
});

// ─── Admin pages (password-gated before the SPA is ever served) ───────────────
if (existsSync(DIST_DIR)) {
  const serveAdmin = (indexPath) => (req, res) => {
    if (!isAuthenticated(req) && !devBypass) {
      challenge(res);
      return res.status(401).type("html").send(
        "<!doctype html><meta charset=utf-8><title>401</title>" +
          "<p>Bejelentkezés szükséges. / Authentication required.</p>",
      );
    }
    if (authConfigured) issueSession(req, res);
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.sendFile(indexPath);
  };

  app.get("/admin/logout", (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.type("html").send(
      "<!doctype html><meta charset=utf-8><title>Kijelentkezve</title>" +
        "<p>Kijelentkezve. / Signed out. <a href=\"/\">Vissza a főoldalra</a></p>",
    );
  });

  app.get("/admin", serveAdmin(join(DIST_DIR, "index.html")));
  app.get("/gellert/admin", serveAdmin(join(DIST_DIR, "gellert", "index.html")));
}

// ─── Unknown API routes ───────────────────────────────────────────────────────
// Previously fell through to the SPA and answered 200 with HTML.
app.all("/api/{*path}", (_req, res) => res.status(404).json({ error: "Not found" }));

// ─── Pages ────────────────────────────────────────────────────────────────────
// Every page is rendered with its own title, canonical, structured data and
// readable content; unknown URLs get a real 404.
if (existsSync(DIST_DIR)) {
  app.get("/{*path}", seo.page);
}

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

// Server-side page rendering for search engines and AI assistants.
//
// The sites are React SPAs: without this module every URL returns the same
// empty <div id="root"></div>, so crawlers that don't run JavaScript (GPTBot,
// ClaudeBot, PerplexityBot…) see no content, and every page carries the
// homepage's title and canonical.
//
// For each page request we take the built index.html and write into it the
// page's own title, description, canonical, Open Graph tags, JSON-LD and a
// plain-HTML rendering of its content. React's createRoot replaces that HTML
// on load, so visitors see the normal app. Content is read from the live data
// files on every request, so admin edits show up immediately.
//
// Also serves robots.txt, sitemap.xml and llms.txt built from the same data,
// and returns real 404s for unknown URLs.

import { readFileSync, existsSync, statSync } from "fs";
import { join } from "path";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// JSON inside <script> must not be able to close the tag.
const jsonLd = (obj) => JSON.stringify(obj).replace(/</g, "\\u003c");

const clip = (s, n = 155) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};

const paragraphs = (s) =>
  String(s ?? "")
    .split(/\n\s*\n|\n/)
    .map((p) => p.trim())
    .filter(Boolean);

// Same slug rule as the client (ServicesSection / ServiceDetail).
export const slugify = (s) =>
  String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

// "06 30 414 0029" → "+36 30 414 0029"
const intlPhone = (p) => {
  const t = String(p ?? "").trim();
  if (!t) return "";
  return t.startsWith("06") ? "+36" + t.slice(2) : t;
};

// "1142 Budapest, Kassai utca 76/2." → PostalAddress
const postalAddress = (address) => {
  const m = String(address ?? "").match(/^\s*(\d{4})\s+([^,]+),\s*(.+?)\s*$/);
  return m
    ? { "@type": "PostalAddress", streetAddress: m[3], addressLocality: m[2], postalCode: m[1], addressCountry: "HU" }
    : { "@type": "PostalAddress", streetAddress: String(address ?? ""), addressLocality: "Budapest", addressCountry: "HU" };
};

const absolute = (origin, url) => {
  if (!url) return "";
  if (/^https?:\/\//.test(url)) return url;
  return origin + (url.startsWith("/") ? url : "/" + url);
};

const listFromText = (s) =>
  String(s ?? "")
    .split(/[;\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

export function createSeo({ distDir, defaults, readTherapists, readSiteContent, dataFiles, zugloOrigin, gellertOrigin }) {
  const templates = {};
  const template = (site) => {
    if (!templates[site]) {
      const file = site === "gellert" ? join(distDir, "gellert", "index.html") : join(distDir, "index.html");
      templates[site] = existsSync(file) ? readFileSync(file, "utf-8") : null;
    }
    return templates[site];
  };

  const lastModified = () => {
    let latest = 0;
    for (const f of dataFiles) if (existsSync(f)) latest = Math.max(latest, statSync(f).mtimeMs);
    return new Date(latest || Date.now()).toISOString().slice(0, 10);
  };

  // ── Site models ────────────────────────────────────────────────────────────
  // Everything a page needs, resolved the same way the client resolves it:
  // admin-edited site content first, shared defaults second.

  const zuglo = () => {
    const d = defaults.zuglo;
    const sc = readSiteContent();
    const contact = { ...d.contact, ...(sc.contact || {}) };
    const footer = { ...d.footer, ...(sc.footer || {}) };
    if (!footer.operator_lines?.length) footer.operator_lines = d.footer.operator_lines; // as Footer.tsx
    const tiles = (sc.services?.tiles?.length ? sc.services.tiles : d.services.tiles)
      .map((t) => ({ ...t, slug: t.slug?.trim() || (t.title ? slugify(t.title) : "") }))
      .filter((t) => t.slug && t.title);
    const therapists = readTherapists().filter((t) => (t.sites || []).includes("zuglo"));
    const about = sc.about?.paragraphs?.filter(Boolean) || [];
    return {
      key: "zuglo",
      origin: zugloOrigin,
      base: "",
      name: d.name,
      description: d.description,
      lead: sc.hero?.subtitle || d.description,
      image: `${zugloOrigin}/og/zuglo.jpg`,
      contact,
      footer,
      tiles,
      services: tiles.map((t) => t.title),
      therapists,
      about,
      // The footer is what a visitor sees, so the schema's profile links are
      // built from it — the two cannot disagree.
      sameAs: [footer.facebook_url, footer.instagram_url].filter(Boolean),
    };
  };

  const gellert = () => {
    const d = defaults.gellert;
    const therapists = readTherapists().filter((t) => (t.sites || []).includes("gellert"));
    return {
      key: "gellert",
      origin: gellertOrigin,
      base: "/gellert",
      name: d.name,
      description: d.description,
      lead: d.description,
      image: `${gellertOrigin}/og/gellert.png`,
      contact: d.contact,
      footer: null,
      tiles: [],
      services: d.services,
      therapists,
      about: [],
      sameAs: d.sameAs,
      foundingDate: d.foundingDate,
      geo: d.geo,
      openingHours: d.openingHours,
    };
  };

  const homeUrl = (s) => `${s.origin}${s.base}/`;
  const therapistUrl = (s, t) => `${s.origin}${s.base}/szakemberek/${t.slug}`;
  const serviceUrl = (s, t) => `${s.origin}${s.base}/szolgaltatasok/${t.slug}`;
  const clinicId = (s) => `${homeUrl(s)}#clinic`;

  // ── Structured data ────────────────────────────────────────────────────────

  const clinicNode = (s) => {
    const node = {
      "@type": "MedicalClinic",
      "@id": clinicId(s),
      name: s.name,
      description: s.description,
      url: homeUrl(s),
      image: s.image,
      address: postalAddress(s.contact.address),
      areaServed: { "@type": "City", name: "Budapest" },
      availableService: s.tiles.length
        ? s.tiles.map((t) => ({ "@type": "MedicalTherapy", name: t.title, url: serviceUrl(s, t) }))
        : s.services.map((name) => ({ "@type": "MedicalTherapy", name })),
      employee: s.therapists.map((t) => ({ "@type": "Person", name: t.name.trim(), jobTitle: t.title, url: therapistUrl(s, t) })),
    };
    const phone = intlPhone(s.contact.phone);
    if (phone) node.telephone = phone;
    if (s.contact.email) node.email = s.contact.email;
    if (s.sameAs.length) node.sameAs = s.sameAs;
    if (s.foundingDate) node.foundingDate = s.foundingDate;
    if (s.geo) node.geo = { "@type": "GeoCoordinates", ...s.geo };
    if (s.openingHours) {
      node.openingHoursSpecification = {
        "@type": "OpeningHoursSpecification",
        dayOfWeek: s.openingHours.days,
        opens: s.openingHours.opens,
        closes: s.openingHours.closes,
      };
    }
    return node;
  };

  const breadcrumbs = (s, items) => ({
    "@type": "BreadcrumbList",
    itemListElement: items.map(([name, url], i) => ({ "@type": "ListItem", position: i + 1, name, item: url })),
  });

  const personNode = (s, t) => {
    const node = {
      "@type": "Person",
      "@id": `${therapistUrl(s, t)}#person`,
      name: t.name.trim(),
      jobTitle: t.title,
      url: therapistUrl(s, t),
      worksFor: { "@id": clinicId(s) },
      workLocation: { "@type": "Place", address: postalAddress(s.contact.address) },
    };
    if (t.description) node.description = clip(t.description, 500);
    if (t.image) node.image = absolute(s.origin, t.image);
    if (t.email) node.email = t.email;
    if (t.phone) node.telephone = t.phone;
    const knows = listFromText(String(t.specialties ?? "").replace(/,/g, ";"));
    if (knows.length) node.knowsAbout = knows;
    const creds = listFromText(t.education);
    if (creds.length) {
      node.hasCredential = creds.map((c) => ({ "@type": "EducationalOccupationalCredential", name: c }));
    }
    return node;
  };

  // ── Page bodies (plain, semantic HTML; React replaces it on load) ──────────

  const nav = (s) =>
    `<header><p><a href="${s.base}/">${esc(s.name)}</a></p></header>`;

  const contactBlock = (s) => {
    const c = s.contact;
    const rows = [
      c.address && `<p><strong>Cím:</strong> ${esc(c.address)}${c.address_subtitle ? ` – ${esc(c.address_subtitle)}` : ""}</p>`,
      c.phone && `<p><strong>Telefon:</strong> ${esc(c.phone)}${c.phone_subtitle ? ` – ${esc(c.phone_subtitle)}` : ""}</p>`,
      c.email && `<p><strong>E-mail:</strong> ${esc(c.email)}</p>`,
      c.hours && `<p><strong>Nyitvatartás:</strong> ${esc(c.hours)}${c.hours_subtitle ? `, ${esc(c.hours_subtitle)}` : ""}</p>`,
      c.transport_public && `<p><strong>Tömegközlekedéssel:</strong> ${esc(c.transport_public)}</p>`,
      c.transport_car && `<p><strong>Autóval:</strong> ${esc(c.transport_car)}</p>`,
    ].filter(Boolean);
    return `<section id="kapcsolat"><h2>Kapcsolat</h2>${rows.join("")}</section>`;
  };

  const footerBlock = (s) => {
    if (!s.footer) return "";
    const f = s.footer;
    const lines = (f.operator_lines || []).map((l) => `<p>${esc(l)}</p>`).join("");
    return `<footer><p>${esc(f.intro || "")}</p><h2>Üzemeltető</h2>${lines}${f.neak_number ? `<p>${esc(f.neak_number)}</p>` : ""}</footer>`;
  };

  const therapistList = (s) =>
    s.therapists.length
      ? `<section id="szakembereink"><h2>Szakembereink</h2><ul>${s.therapists
          .map((t) => `<li><a href="${s.base}/szakemberek/${esc(t.slug)}">${esc(t.name.trim())}</a> – ${esc(t.title)}</li>`)
          .join("")}</ul></section>`
      : "";

  const serviceList = (s) =>
    s.tiles.length
      ? `<section id="szolgaltatasok"><h2>Szolgáltatásaink</h2><ul>${s.tiles
          .map((t) => `<li><a href="${s.base}/szolgaltatasok/${esc(t.slug)}">${esc(t.title)}</a>${t.description ? ` – ${esc(t.description)}` : ""}</li>`)
          .join("")}</ul></section>`
      : `<section id="szolgaltatasok"><h2>Szolgáltatásaink</h2><ul>${s.services.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></section>`;

  // ── Page builders ──────────────────────────────────────────────────────────

  const homePage = (s) => ({
    status: 200,
    title: s.key === "zuglo"
      ? "Zuglói Pszichológiai Központ | Pszichoterápia Budapest XIV. kerület"
      : "Gellérthegyi Pszichológiai Rendelő | Pszichoterápia Budapest XI. kerület",
    description: clip(s.description),
    canonical: homeUrl(s),
    ogType: "website",
    image: s.image,
    graph: [clinicNode(s)],
    body:
      nav(s) +
      `<main><h1>${esc(s.name)}</h1><p>${esc(s.lead)}</p>` +
      serviceList(s) +
      therapistList(s) +
      (s.about.length ? `<section id="rolunk"><h2>Rólunk</h2>${s.about.map((p) => `<p>${esc(p)}</p>`).join("")}</section>` : "") +
      contactBlock(s) +
      `</main>` +
      footerBlock(s),
  });

  const therapistPage = (s, t) => {
    const name = t.name.trim();
    const specialties = listFromText(String(t.specialties ?? "").replace(/,/g, ";"));
    const education = listFromText(t.education);
    return {
      status: 200,
      title: `${name} – ${t.title} | ${s.name}`,
      description: clip(t.description || `${name} – ${t.title}. ${s.name}, ${s.contact.address}.`),
      canonical: therapistUrl(s, t),
      ogType: "profile",
      image: t.image ? absolute(s.origin, t.image) : s.image,
      graph: [
        personNode(s, t),
        clinicNode(s),
        breadcrumbs(s, [[s.name, homeUrl(s)], ["Szakembereink", `${homeUrl(s)}#szakembereink`], [name, therapistUrl(s, t)]]),
      ],
      body:
        nav(s) +
        `<main><article><h1>${esc(name)}</h1><p>${esc(t.title)}</p>` +
        paragraphs(t.description).map((p) => `<p>${esc(p)}</p>`).join("") +
        (specialties.length ? `<h2>Szakterületek</h2><ul>${specialties.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
        (education.length ? `<h2>Végzettség</h2><ul>${education.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
        (t.hours ? `<h2>Rendelési idő</h2><p>${esc(t.hours)}</p>` : "") +
        (t.email || t.phone
          ? `<h2>Elérhetőség</h2>${t.email ? `<p>E-mail: ${esc(t.email)}</p>` : ""}${t.phone ? `<p>Telefon: ${esc(t.phone)}</p>` : ""}`
          : "") +
        `<p>Rendelő: ${esc(s.name)}, ${esc(s.contact.address)}</p>` +
        `</article><p><a href="${s.base}/#szakembereink">Vissza a szakemberekhez</a></p></main>` +
        footerBlock(s),
    };
  };

  const servicePage = (s, tile) => {
    const others = s.tiles.filter((t) => t.slug !== tile.slug).slice(0, 3);
    const body = paragraphs(tile.content);
    return {
      status: 200,
      title: `${tile.title} | ${s.name}`,
      description: clip(tile.description || `${tile.title} – ${s.name}, ${s.contact.address}.`),
      canonical: serviceUrl(s, tile),
      ogType: "website",
      image: s.image,
      graph: [
        {
          "@type": "Service",
          "@id": `${serviceUrl(s, tile)}#service`,
          name: tile.title,
          serviceType: tile.title,
          description: tile.description || undefined,
          url: serviceUrl(s, tile),
          provider: { "@id": clinicId(s) },
          areaServed: { "@type": "City", name: "Budapest" },
        },
        clinicNode(s),
        breadcrumbs(s, [[s.name, homeUrl(s)], ["Szolgáltatásaink", `${homeUrl(s)}#szolgaltatasok`], [tile.title, serviceUrl(s, tile)]]),
      ],
      body:
        nav(s) +
        `<main><article><h1>${esc(tile.title)}</h1>` +
        (tile.description ? `<p>${esc(tile.description)}</p>` : "") +
        body.map((p) => `<p>${esc(p)}</p>`).join("") +
        `</article>` +
        (others.length
          ? `<section><h2>További szolgáltatásaink</h2><ul>${others
              .map((o) => `<li><a href="${s.base}/szolgaltatasok/${esc(o.slug)}">${esc(o.title)}</a></li>`)
              .join("")}</ul></section>`
          : "") +
        contactBlock(s) +
        `</main>` +
        footerBlock(s),
    };
  };

  const notFoundPage = (s) => ({
    status: 404,
    title: `Az oldal nem található | ${s.name}`,
    description: "A keresett oldal nem található.",
    canonical: null,
    noindex: true,
    body: nav(s) + `<main><h1>Az oldal nem található</h1><p><a href="${s.base}/">Vissza a főoldalra</a></p></main>`,
  });

  // ── Rendering ──────────────────────────────────────────────────────────────

  const render = (s, page) => {
    const tpl = template(s.key);
    if (!tpl) return null;
    const head = [
      `<meta name="description" content="${esc(page.description)}">`,
      page.noindex && `<meta name="robots" content="noindex">`,
      page.canonical && `<link rel="canonical" href="${esc(page.canonical)}">`,
      `<meta property="og:site_name" content="${esc(s.name)}">`,
      `<meta property="og:locale" content="hu_HU">`,
      `<meta property="og:title" content="${esc(page.title)}">`,
      `<meta property="og:description" content="${esc(page.description)}">`,
      page.canonical && `<meta property="og:url" content="${esc(page.canonical)}">`,
      page.ogType && `<meta property="og:type" content="${esc(page.ogType)}">`,
      page.image && `<meta property="og:image" content="${esc(page.image)}">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      page.graph && `<script type="application/ld+json">${jsonLd({ "@context": "https://schema.org", "@graph": page.graph })}</script>`,
    ]
      .filter(Boolean)
      .join("\n    ");

    return tpl
      .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(page.title)}</title>`)
      .replace(/<meta name="description"[^>]*>\s*/, "")
      .replace("</head>", `    ${head}\n  </head>`)
      .replace('<div id="root"></div>', `<div id="root">${page.body}</div>`);
  };

  const send = (res, s, page) => {
    const html = render(s, page);
    if (html === null) return false;
    res.status(page.status).set("Cache-Control", "no-cache").type("html").send(html);
    return true;
  };

  // ── Routing ────────────────────────────────────────────────────────────────

  const resolve = (s, path) => {
    if (path === "/" || path === "") return homePage(s);
    let m = path.match(/^\/szakemberek\/([^/]+)$/);
    if (m) {
      const t = s.therapists.find((x) => x.slug === decodeURIComponent(m[1]));
      return t ? therapistPage(s, t) : notFoundPage(s);
    }
    m = path.match(/^\/szolgaltatasok\/([^/]+)$/);
    if (m && s.tiles.length) {
      const tile = s.tiles.find((x) => x.slug === decodeURIComponent(m[1]));
      return tile ? servicePage(s, tile) : notFoundPage(s);
    }
    return notFoundPage(s);
  };

  // GET handler for every non-API, non-asset page URL.
  const page = (req, res, next) => {
    if (req.path === "/gellert") return res.redirect(301, "/gellert/");
    const isGellert = req.path.startsWith("/gellert/");
    const s = isGellert ? gellert() : zuglo();
    const sub = isGellert ? req.path.slice("/gellert".length) : req.path;
    if (!send(res, s, resolve(s, sub))) next();
  };

  // ── robots.txt, sitemap.xml, llms.txt ──────────────────────────────────────

  const robots = (_req, res) => {
    res.type("text/plain").send(
      [
        "User-agent: *",
        "Allow: /",
        "Disallow: /admin",
        "Disallow: /gellert/admin",
        "Disallow: /api/admin/",
        "",
        `Sitemap: ${zugloOrigin}/sitemap.xml`,
        `Sitemap: ${gellertOrigin}/gellert/sitemap.xml`,
        "",
      ].join("\n"),
    );
  };

  const sitemap = (s) => (_req, res) => {
    const lastmod = lastModified();
    const urls = [
      [homeUrl(s), "1.0"],
      ...s.tiles.map((t) => [serviceUrl(s, t), "0.8"]),
      ...s.therapists.map((t) => [therapistUrl(s, t), "0.7"]),
    ];
    res.type("application/xml").set("Cache-Control", "no-cache").send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        urls.map(([loc, p]) => `  <url><loc>${esc(loc)}</loc><lastmod>${lastmod}</lastmod><priority>${p}</priority></url>`).join("\n") +
        `\n</urlset>\n`,
    );
  };

  // https://llmstxt.org — a Markdown summary written for language models.
  const llms = (s) => (_req, res) => {
    const c = s.contact;
    const lines = [
      `# ${s.name}`,
      "",
      `> ${s.description}`,
      "",
      c.address && `- Cím: ${c.address}${c.address_subtitle ? ` – ${c.address_subtitle}` : ""}`,
      c.phone && `- Telefon: ${c.phone}${c.phone_subtitle ? ` – ${c.phone_subtitle}` : ""}`,
      c.email && `- E-mail: ${c.email}`,
      c.hours && `- Nyitvatartás: ${c.hours}${c.hours_subtitle ? `, ${c.hours_subtitle}` : ""}`,
      c.transport_public && `- Megközelítés: ${c.transport_public}`,
      s.footer?.neak_number && `- ${s.footer.neak_number}`,
      "",
      "## Szolgáltatások",
      "",
      ...(s.tiles.length
        ? s.tiles.map((t) => `- [${t.title}](${serviceUrl(s, t)})${t.description ? `: ${t.description}` : ""}`)
        : s.services.map((n) => `- ${n}`)),
      "",
      "## Szakemberek",
      "",
      ...s.therapists.map((t) => `- [${t.name.trim()}](${therapistUrl(s, t)}): ${t.title}`),
      "",
    ].filter((l) => l !== false && l !== undefined && l !== null && l !== 0);
    res.type("text/markdown; charset=utf-8").set("Cache-Control", "no-cache").send(lines.join("\n"));
  };

  return {
    page,
    robots,
    zugloSitemap: (req, res) => sitemap(zuglo())(req, res),
    gellertSitemap: (req, res) => sitemap(gellert())(req, res),
    zugloLlms: (req, res) => llms(zuglo())(req, res),
    gellertLlms: (req, res) => llms(gellert())(req, res),
  };
}

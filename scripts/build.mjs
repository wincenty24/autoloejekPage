import { meters, andromedaReferences, modularMeterReferences } from "../public/meter-configurator/catalog.mjs";
import { buildProvenanceMap, annotateImages } from "./image-provenance.mjs";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { loadInvestments, copyInvestmentImages, renderInvestments, renderInvestment, investmentFilename, investmentText } from "./investments.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(projectRoot, "src");
const publicRoot = path.join(projectRoot, "public");
const outputRoot = path.join(projectRoot, "_site");
const manualContent = prepareManual(await readFile(path.join(sourceRoot, "includes", "manual-polish.html"), "utf8"));
const config = JSON.parse(await readFile(path.join(projectRoot, "site.config.json"), "utf8"));
const usedTranslations = Object.fromEntries(config.languages.map(language => [language, new Set()]));
const assetVersions = {};
const investments = await loadInvestments(process.env.INVESTMENTS_DIR ? path.resolve(projectRoot, process.env.INVESTMENTS_DIR) : path.join(projectRoot, "content", "investments"));
const provenanceManifest = JSON.parse(await readFile(path.join(projectRoot, "content", "image-provenance.json"), "utf8"));
const imageProvenance = await buildProvenanceMap(publicRoot, investments, provenanceManifest);
const buildPages = [...config.pages, ...investments.map(investment => ({
  source: "projects.html",
  output: investmentFilename(investment),
  titleKey: "investmentPageTitle",
  descriptionKey: "investmentPageDescription",
  investment
}))];

for (const filename of ["styles.css", "site.js", "theme.js", "electrical-simulator.css", "electrical-simulator.js", "water-hammer.css", "water-hammer.js"]) {
  const contents = await readFile(path.join(publicRoot, filename));
  assetVersions[filename] = createHash("sha256").update(contents).digest("hex").slice(0, 10);
}

function prepareManual(html) {
  // Keep imported document IDs separate from the site's controls and repair
  // the original numbered table-of-contents links after chapter conversion.
  const ids = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) =>
    [id, id.startsWith("manual-") ? id : `manual-${id}`]));
  html = html.replace(/\sid="([^"]+)"/g, (_, id) => ` id="${ids.get(id)}"`);
  html = html.replace(/<a\b([^>]*?)href="#([^"]+)"([^>]*)>/g, (tag, before, id, after) => {
    const target = ids.get(id) ?? ids.get(`manual-${id.replace(/^\d+-/, "")}`);
    if (!target) return tag;
    const marker = tag.includes("data-manual-chapter-link") ? "" : " data-manual-chapter-link";
    return `<a${before}href="#${target}"${after}${marker}>`;
  });
  return `<div lang="pl">${html.replace(/<(table|pre)(?=[\s>])/g, '<$1 tabindex="0"')}</div>`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderMeterCatalogue(language) {
  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 2 });
  const flow = value => value == null ? "-" : number.format(value * 1000 / 60);
  const catalogue = [...meters, ...andromedaReferences, ...modularMeterReferences].sort((a, b) =>
    a.manufacturer.localeCompare(b.manufacturer, language) || a.dn - b.dn ||
    a.q3 - b.q3 || a.model.localeCompare(b.model, language));
  return catalogue.map(meter => {
    const horizontal = meter.ranges.find(range => range.position === "horizontal-up");
    const temperature = meter.temperature?.map(value => number.format(value)).join("–");
    const pulse = meter.pulse.litres == null ? "-" : `${number.format(meter.pulse.litres)} L`;
    const separateModule = meter.pulse.retrofit ? (language === "pl" ? " · osobny moduł" : " · separate module") : "";
    const pressureLoss = meter.kv > 0 && meter.q3 >= 2.4 ? number.format((2.4 / meter.kv) ** 2) : "-";
    const cells = [meter.dn, meter.connection, flow(horizontal?.q1), flow(horizontal?.q2),
      flow(meter.q3), flow(meter.q4), temperature ? `${temperature} °C` : meter.temperatureClasses?.join(" / ") ?? "-",
      `${meter.pulse.model} · ${pulse}${separateModule}`, pressureLoss];
    const name = escapeHtml(`${meter.manufacturer} ${meter.model}`);
    return `<tr data-dn="${meter.dn}" data-q3="${meter.q3}"><th scope="row"><a href="${escapeHtml(meter.documentation)}">${name}</a></th>${
      cells.map(value => `<td>${escapeHtml(String(value))}</td>`).join("")
    }</tr>`;
  }).join("\n");
}

function requireTranslation(dictionary, key, language) {
  if (!(key in dictionary)) {
    throw new Error(`Missing translation "${key}" for language "${language}"`);
  }
  usedTranslations[language].add(key);
  return dictionary[key];
}

async function loadDictionary(language) {
  const localeDirectory = path.join(sourceRoot, "locales", language);
  const filenames = (await readdir(localeDirectory)).filter(name => name.endsWith(".json")).sort();
  const dictionary = {};

  for (const filename of filenames) {
    const entries = JSON.parse(await readFile(path.join(localeDirectory, filename), "utf8"));
    for (const [key, value] of Object.entries(entries)) {
      if (key in dictionary) {
        throw new Error(`Duplicate translation "${key}" in language "${language}"`);
      }
      dictionary[key] = value;
    }
  }

  return dictionary;
}

function replaceTranslatedAttributes(html, dictionary, language, dataAttribute, targetAttribute) {
  const tagPattern = new RegExp(`<[^>]+\\s${dataAttribute}="([^"]+)"[^>]*>`, "g");

  return html.replace(tagPattern, tag => {
    const key = tag.match(new RegExp(`${dataAttribute}="([^"]+)"`))[1];
    const value = escapeHtml(requireTranslation(dictionary, key, language));
    let result = tag.replace(new RegExp(`\\s${dataAttribute}="[^"]+"`), "");
    const targetPattern = new RegExp(`\\s${targetAttribute}="[^"]*"`);

    if (targetPattern.test(result)) {
      return result.replace(targetPattern, ` ${targetAttribute}="${value}"`);
    }

    return result.replace(/(\/?)>$/, (_, closingSlash) => ` ${targetAttribute}="${value}"${closingSlash}>`);
  });
}

function applyTranslations(template, dictionary, language) {
  let html = template.replaceAll("/{lang}/", `/${language}/`);
  const elementPattern = /<([a-zA-Z][\w:-]*)([^>]*\sdata-i18n="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/g;

  html = html.replace(elementPattern, (_match, tagName, attributes, key) => {
    const translated = escapeHtml(requireTranslation(dictionary, key, language));
    const cleanAttributes = attributes.replace(/\sdata-i18n="[^"]+"/, "");
    return `<${tagName}${cleanAttributes}>${translated}</${tagName}>`;
  });
  html = replaceTranslatedAttributes(html, dictionary, language, "data-i18n-alt", "alt");
  html = replaceTranslatedAttributes(html, dictionary, language, "data-i18n-aria-label", "aria-label");

  html = replaceTranslatedAttributes(html, dictionary, language, "data-i18n-src", "src");

  const remaining = [...html.matchAll(/data-i18n(?:-alt|-aria-label|-src)?="([^"]+)"/g)].map(match => match[1]);
  if (remaining.length) {
    throw new Error(`Unprocessed translation keys in ${language}: ${remaining.join(", ")}`);
  }

  return html;
}

function pageUrl(language, filename) {
  return filename === "index.html" ? `/${language}/` : `/${language}/${filename}`;
}

function makeLanguageOptions(page, language, dictionaries) {
  return config.languages.map(code => {
    const name = escapeHtml(requireTranslation(dictionaries[code], "name", code));
    const selected = code === language ? " selected" : "";
    return `<option value="../${code}/${page.output}"${selected}>${name}</option>`;
  }).join("");
}

function faviconLink(prefix = "") {
  return `<link rel="icon" type="image/png" sizes="96x96" href="${prefix}favicon.png">`;
}

function addMetadata(html, page, language, dictionary) {
  const canonical = new URL(pageUrl(language, page.output), config.baseUrl).href;
  const alternates = config.languages.map(code => {
    const href = new URL(pageUrl(code, page.output), config.baseUrl).href;
    return `<link rel="alternate" hreflang="${code}" href="${href}">`;
  });
  const fallback = new URL(pageUrl(config.defaultLanguage, page.output), config.baseUrl).href;
  alternates.push(`<link rel="alternate" hreflang="x-default" href="${fallback}">`);

  html = html.replace(/<html\b[^>]*>/, `<html lang="${language}">`);
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(requireTranslation(dictionary, page.titleKey, language))}</title>`);
  html = html.replace("</head>", `<meta name="description" content="${escapeHtml(requireTranslation(dictionary, page.descriptionKey, language))}"><link rel="canonical" href="${canonical}">${alternates.join("")}${faviconLink("../")}</head>`);
  return html;
}

function adjustAssetPaths(html) {
  return html
    .replaceAll('href="styles.css"', `href="../styles.css?v=${assetVersions["styles.css"]}"`)
    .replaceAll('href="meter-configurator/', 'href="../meter-configurator/')
    .replaceAll('src="meter-configurator/', 'src="../meter-configurator/')
    .replaceAll('href="assets/', 'href="../assets/')
    .replaceAll('src="assets/', 'src="../assets/')
    .replace(/\bsrcset="([^"]*)"/g, (_, candidates) =>
      `srcset="${candidates.replace(/(^|,\s*)assets\//g, "$1../assets/")}"`)
    .replaceAll('src="theme.js"', `src="../theme.js?v=${assetVersions["theme.js"]}"`)
    .replaceAll('src="site.js"', `src="../site.js?v=${assetVersions["site.js"]}"`)
    .replaceAll('href="../electrical-simulator.css"', `href="../electrical-simulator.css?v=${assetVersions["electrical-simulator.css"]}"`)
    .replaceAll('src="../electrical-simulator.js"', `src="../electrical-simulator.js?v=${assetVersions["electrical-simulator.js"]}"`)
    .replaceAll('href="../water-hammer.css"', `href="../water-hammer.css?v=${assetVersions["water-hammer.css"]}"`)
    .replaceAll('src="../water-hammer.js"', `src="../water-hammer.js?v=${assetVersions["water-hammer.js"]}"`);
}

function orderSections(html) {
  const containerPattern = /(<section\b[^>]*\sdata-ordered-sections[^>]*>)([\s\S]*?)(<\/section>)/g;
  const sectionPattern = /<details\b[^>]*\sdata-section-order="(\d+)"[^>]*>[\s\S]*?<\/details>/g;

  return html.replace(containerPattern, (container, openingTag, content, closingTag) => {
    const sections = [...content.matchAll(sectionPattern)].map(match => ({
      html: match[0].replace(/\sdata-section-order="\d+"/, ""),
      order: Number(match[1])
    }));

    if (!sections.length) return container;
    const remainingContent = content.replace(sectionPattern, "").trim();
    if (remainingContent) throw new Error("Ordered section container contains unsupported content");

    const cleanOpeningTag = openingTag.replace(/\sdata-ordered-sections/, "");
    const orderedContent = sections
      .sort((first, second) => first.order - second.order)
      .map(section => `      ${section.html}`)
      .join("\n");
    return `${cleanOpeningTag}\n${orderedContent}\n    ${closingTag}`;
  });
}

function addNextPageLink(html, page, language, dictionary) {
  if (page.returnToParent) {
    const parent = config.pages.find(item => item.output === page.parent);
    const label = escapeHtml(requireTranslation(dictionary, page.returnToParentLabelKey ?? "backToVisualizations", language));
    const link = `<div class="next-page"><a class="next-page-link" href="${escapeHtml(parent.output)}"><span aria-hidden="true">←</span><span>${label}</span></a></div>`;
    return html.replace("</main>", `${link}</main>`);
  }
  if (page.output === "index.html" || page.footerOnly || (page.parent && !page.nextPage)) return html;
  let nextPage = page.nextPage;
  if (!nextPage) {
    const sequence = config.pages.filter(item => !item.footerOnly && !item.parent);
    const currentIndex = sequence.findIndex(item => item.source === page.source);
    nextPage = sequence[(currentIndex + 1) % sequence.length];
  }
  const label = nextPage.labelKey
    ? requireTranslation(dictionary, nextPage.labelKey, language)
    : `${requireTranslation(dictionary, "nextPageLabel", language)}: ${requireTranslation(dictionary, nextPage.navKey, language)}`;
  const link = `<div class="next-page"><a class="next-page-link" href="${escapeHtml(nextPage.output)}"><span>${escapeHtml(label)}</span><span aria-hidden="true">→</span></a></div>`;
  return html.replace("</main>", `${link}</main>`);
}

function makeRedirect(page) {
  const targets = Object.fromEntries(config.languages.map(language => [language, pageUrl(language, page.output).slice(1)]));
  const fallback = targets.en;
  const canonical = new URL(pageUrl(config.defaultLanguage, page.output), config.baseUrl).href;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Autolejek</title>${faviconLink()}<link rel="canonical" href="${canonical}"><noscript><meta http-equiv="refresh" content="0;url=${escapeHtml(fallback)}"></noscript><script>
const targets = ${JSON.stringify(targets)};
const preferences = navigator.languages?.length ? navigator.languages : [navigator.language];
const language = preferences.map(locale => locale?.toLowerCase().split("-")[0])
  .find(code => Object.prototype.hasOwnProperty.call(targets, code)) ?? "en";
location.replace(targets[language] + location.search + location.hash);
</script></head><body><p><a href="${escapeHtml(fallback)}">Continue to Autolejek</a></p></body></html>\n`;
}

await rm(outputRoot, { recursive: true, force: true });
await mkdir(outputRoot, { recursive: true });
await cp(publicRoot, outputRoot, {
  recursive: true,
  filter: filename => !filename.endsWith(":Zone.Identifier") && !filename.endsWith(".prompt.txt")
});
await copyInvestmentImages(investments, outputRoot);

const dictionaries = {};
for (const language of config.languages) {
  dictionaries[language] = await loadDictionary(language);
}

const referenceKeys = Object.keys(dictionaries[config.defaultLanguage]).sort();
for (const language of config.languages) {
  const languageKeys = Object.keys(dictionaries[language]).sort();
  const missing = referenceKeys.filter(key => !languageKeys.includes(key));
  const extra = languageKeys.filter(key => !referenceKeys.includes(key));
  if (missing.length || extra.length) {
    throw new Error(`Translation key mismatch for "${language}". Missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"}`);
  }
}

for (const page of buildPages) {
  const sourceTemplate = await readFile(path.join(sourceRoot, "pages", page.source), "utf8");
  const template = sourceTemplate.replace("<!-- MANUAL_POLISH_CONTENT -->", manualContent);

  for (const language of config.languages) {
    const content = page.investment ? investmentText(page.investment, language).text : null;
    const dictionary = content ? { ...dictionaries[language], investmentPageTitle: `${content.title} - Autolejek`, investmentPageDescription: content.description.short } : dictionaries[language];
    let html = applyTranslations(template, dictionary, language);
    if (page.investment) {
      html = html.replace(/<main>[\s\S]*?<\/main>/, () => renderInvestment(page.investment, language));
      html = html.replace('aria-current="page"', 'aria-current="location"');
    }
    html = html.replace("<!-- INVESTMENTS_CONTENT -->", () => renderInvestments(investments, language));
    if (page.output === "water-meter-catalog.html") {
      html = html.replace("<!-- METER_CATALOG_ROWS -->", () => renderMeterCatalogue(language));
    }
    html = annotateImages(html, language, imageProvenance);
    html = orderSections(html);
    html = addNextPageLink(html, page, language, dictionary);
    html = addMetadata(html, page, language, dictionary);
    html = html.replace(/<select id="language"([^>]*)><\/select>/, `<select id="language"$1>${makeLanguageOptions(page, language, dictionaries)}</select>`);
    html = adjustAssetPaths(html).replaceAll('src="i18n.js"', `src="../site.js?v=${assetVersions["site.js"]}"`);

    const destination = path.join(outputRoot, language, page.output);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, html);
  }

  await writeFile(path.join(outputRoot, page.output), makeRedirect(page));
}

// Keep bookmarks to the former electrical pages working in both languages.
for (const name of ['visualization', 'flow-meter']) {
  const output = `electrical-${name}.html`;
  for (const language of config.languages) {
    const target = name === 'flow-meter' ? 'hydraulic-visualization.html#installation-diagram'
      : 'visualization.html#detailed-electrical-installation';
    await writeFile(path.join(outputRoot, language, output),
      `<!doctype html><html lang="${language}"><meta charset="utf-8"><title>Autolejek</title>${faviconLink("../")}<meta http-equiv="refresh" content="0;url=${target}"><a href="${target}">Autolejek</a></html>`);
  }
  await writeFile(path.join(outputRoot, output), makeRedirect({output}));
}

const sitemapEntries = config.languages.flatMap(language => buildPages.map(page => {
  const url = new URL(pageUrl(language, page.output), config.baseUrl).href;
  return `  <url><loc>${escapeHtml(url)}</loc></url>`;
}));
await writeFile(path.join(outputRoot, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapEntries.join("\n")}\n</urlset>\n`);

for (const language of config.languages) {
  const unused = Object.keys(dictionaries[language]).filter(key => !usedTranslations[language].has(key));
  if (unused.length) {
    throw new Error(`Unused translations for "${language}": ${unused.join(", ")}`);
  }
}

console.log(`Built ${buildPages.length * config.languages.length} localized pages in _site/`);

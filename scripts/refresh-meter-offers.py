"""Refresh the static Polish retailer snapshot: python3 scripts/refresh-meter-offers.py --country PL (requires lxml)."""
import argparse
import json
import re
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen

from lxml import html

ARMATURA = "https://www.skleparmatura.pl"
AQUA = "https://aqua24.pl/urzadzenia-pomiarowe/20837-apator-powogaz-wodomierz-js-63-nk-master-dn25-114.html"
OUTPUT = Path(__file__).resolve().parents[1] / "public/meter-configurator/offers-pl.mjs"


def page(url):
    with urlopen(Request(url, headers={"User-Agent": "Autolejek offer checker/1.0"}), timeout=15) as response:
        if urlsplit(response.url).hostname != urlsplit(url).hostname:
            raise ValueError(f"Unexpected redirect from {url}")
        return html.fromstring(response.read())


def words(element):
    return " ".join(element.text_content().split())


def armatura():
    shipping = page(ARMATURA + "/transport-i-ceny.html")
    if "na terenie Polski" not in words(shipping):
        raise ValueError("Check Armatura delivery policy")
    category = page(ARMATURA + "/bemeters/wodomierz-z-nadajnikiem-impulsow-1/")
    links = category.xpath('//a[contains(., "GSD8-R") and contains(., "1impuls=1Litr")]/@href')
    for href in dict.fromkeys(links):
        url = urljoin(ARMATURA, href)
        if urlsplit(url).netloc != urlsplit(ARMATURA).netloc:
            continue
        product = page(url)
        title = " ".join(map(words, product.xpath("//h2")))
        variant = re.search(r"GSD8-R.*?\b(AF|AC)\s+Q3-([\d,]+)\s*m3/h\s+DN\s*(\d+)", title, re.I)
        if not variant or "1impuls=1Litr" not in title or "nadajnikiem" not in title:
            continue
        water, q3, dn = variant.groups()
        prices = product.xpath('//*[contains(concat(" ",normalize-space(@class)," ")," price_container ")]//*[@class="brutto"]')
        price = re.search(r"(\d+[,.]\d{2})\s*zł", words(prices[0])) if len(prices) == 1 else None
        yield dict(store="SklepArmatura.pl", url=url, manufacturer="B-Meters", model="GSD8-R",
                   dn=int(dn), q3=float(q3.replace(",", ".")), hot=water.upper() == "AC", litres=1,
                   price=float(price[1].replace(",", ".")) if price else None, stock="unknown")


def aqua():
    product = page(AQUA)
    specs = {words(cells[0]): words(cells[1]) for row in product.xpath("//tr")
             if len(cells := row.xpath("./th|./td")) == 2}
    title = " ".join(map(words, product.xpath("//h1")))
    if not ("6,3-NK Master+" in title and "zimna" in title and
            specs.get("Średnica nominalna") == "DN25" and specs.get("Długość zabudowy L") == "165 mm" and
            "10 dm³/impuls" in specs.get("Nadajnik impulsów", "") and
            specs.get("Ciągły strumień objętości Q3", "").startswith("6,3 ")):
        return
    for script in product.xpath('//script[@type="application/ld+json"]/text()'):
        data = json.loads(script)
        if not isinstance(data, dict) or data.get("@type") != "Product" or data.get("name") != title:
            continue
        for offer in data.get("offers", []):
            destination = offer.get("shippingDetails", {}).get("shippingDestination", {})
            if destination.get("addressCountry") != "PL" or offer.get("url") != AQUA:
                continue
            prices = [Decimal(p["price"]) for p in offer.get("priceSpecification", [])
                      if p.get("priceType", "").endswith("/SalePrice") and p.get("priceCurrency") == "PLN"]
            stock = offer.get("availability", "").split("/")[-1]
            yield dict(store="Aqua24", url=AQUA, manufacturer="Apator", model="JS 6,3/165-NK Master+",
                       q3=6.3, dn=25, hot=False, length=165, litres=10, sellerCode=specs.get("Kod producenta"),
                       price=float(prices[0]) if prices and prices[0] > 0 else None,
                       stock={"InStock": "in", "OutOfStock": "out"}.get(stock, "unknown"))
            return


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--country", choices=["PL"], default="PL")
    args = parser.parse_args()
    offers = [*armatura(), *aqua()]
    if not offers:
        raise SystemExit("No offers parsed. Check retailer formats before replacing the snapshot.")
    snapshot = dict(country=args.country, checked=datetime.now(timezone.utc).isoformat(timespec="seconds"), offers=offers)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=OUTPUT.parent, delete=False) as tmp:
        tmp.write("export default " + json.dumps(snapshot, ensure_ascii=False, indent=2) + ";\n")
    Path(tmp.name).chmod(0o644)
    Path(tmp.name).replace(OUTPUT)
    print(f"{len(offers)} offers from {len({o['store'] for o in offers})} shops")


if __name__ == "__main__":
    main()

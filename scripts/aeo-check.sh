#!/usr/bin/env bash
# Re-runs the AEO audit's crawler checks: fetches pages the way an AI crawler
# does (no JavaScript, GPTBot user agent) and checks each one has its own
# title, a self-referencing canonical, readable content and structured data.
#
#   bash scripts/aeo-check.sh                      # local server on :3001
#   bash scripts/aeo-check.sh https://zugloirendelo.hu
#
# Exits non-zero if any check fails.

set -uo pipefail
BASE="${1:-http://localhost:3001}"
BASE="${BASE%/}"
UA="Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok()  { echo "  PASS  $1"; pass=$((pass+1)); }
bad() { echo "  FAIL  $1"; fail=$((fail+1)); }
check() { if [ "$2" = "$3" ]; then ok "$1 ($3)"; else bad "$1 — expected $2, got $3"; fi; }

fetch() { curl -s -A "$UA" -o "$TMP/page" -w '%{http_code}' "$1"; }
title_of() { grep -o '<title>[^<]*' "$TMP/page" | head -1 | sed 's/<title>//'; }
canonicals() { grep -o 'rel="canonical" href="[^"]*' "$TMP/page" | sed 's/.*href="//'; }
words_of() {
  sed -n '/<body>/,/<\/body>/p' "$TMP/page" | sed -e 's/<script[^>]*>.*<\/script>//g' -e 's/<[^>]*>/ /g' | wc -w | tr -d ' '
}
path_of() { echo "$1" | sed -E 's#^https?://[^/]+##'; }

echo "AEO check: $BASE"
echo

echo "=== robots.txt, sitemap, llms.txt ==="
check "robots.txt" 200 "$(fetch "$BASE/robots.txt")"
grep -q '^Sitemap: ' "$TMP/page" && ok "robots.txt lists a sitemap" || bad "robots.txt has no Sitemap: line"
check "sitemap.xml" 200 "$(fetch "$BASE/sitemap.xml")"
grep -o '<loc>[^<]*' "$TMP/page" | sed 's/<loc>//' > "$TMP/urls"
n=$(wc -l < "$TMP/urls" | tr -d ' ')
[ "$n" -gt 1 ] && ok "sitemap lists $n URLs" || bad "sitemap lists $n URLs"
check "llms.txt" 200 "$(fetch "$BASE/llms.txt")"
grep -q '^# ' "$TMP/page" && ok "llms.txt is Markdown, not the app shell" || bad "llms.txt is not Markdown"

echo
echo "=== every sitemap URL, as a crawler sees it ==="
: > "$TMP/titles"
while read -r url; do
  path=$(path_of "$url"); [ -z "$path" ] && path="/"
  code=$(fetch "$BASE$path")
  t=$(title_of); echo "$t" >> "$TMP/titles"
  c=$(canonicals); cn=$(echo -n "$c" | grep -c . || true)
  w=$(words_of)
  ld=$(grep -c 'application/ld+json' "$TMP/page" || true)
  problems=""
  [ "$code" = 200 ] || problems+=" status=$code"
  [ "$cn" = 1 ] || problems+=" canonicals=$cn"
  [ "$cn" = 1 ] && [ "$(path_of "$c")" != "$path" ] && problems+=" canonical→$(path_of "$c")"
  [ "$w" -ge 40 ] || problems+=" words=$w"
  [ "$ld" -ge 1 ] || problems+=" no-schema"
  if [ -z "$problems" ]; then ok "$path  ($w words)"; else bad "$path:$problems"; fi
done < "$TMP/urls"
distinct=$(sort -u "$TMP/titles" | wc -l | tr -d ' ')
check "distinct titles across sitemap" "$n" "$distinct"

echo
echo "=== error handling ==="
check "unknown URL"        404 "$(fetch "$BASE/ez-az-oldal-nem-letezik")"
check "unknown colleague"  404 "$(fetch "$BASE/szakemberek/nincs-ilyen-szakember")"
check "unknown service"    404 "$(fetch "$BASE/szolgaltatasok/nincs-ilyen")"
grep -q 'name="robots" content="noindex"' "$TMP/page" && ok "404 page is noindex" || bad "404 page is indexable"
check "unknown API route"  404 "$(fetch "$BASE/api/nincs-ilyen")"
check "former /gellert/ pages are gone" 410 "$(fetch "$BASE/gellert/")"

echo
echo "=== known data errors are gone ==="
fetch "$BASE/" > /dev/null
grep -q '000-0000' "$TMP/page" && bad "placeholder phone number still present" || ok "no placeholder phone number"
grep -q '"Psychiatry"' "$TMP/page" && bad "medicalSpecialty Psychiatry still present" || ok "no Psychiatry specialty"
grep -q 'lovable.app' "$TMP/page" && bad "Lovable preview image still used" || ok "no Lovable preview image"
grep -q 'gellerthegyirendelo' "$TMP/page" && bad "homepage references the Gellért site" || ok "homepage does not link to the Gellért site"
grep -qE '414 ?0?0? ?29|4140029' "$TMP/page" && bad "old Gellért booking number still shown (check Admin → Kapcsolat → Telefon)" || ok "old Gellért booking number gone"

echo
echo "passed: $pass   failed: $fail"
[ "$fail" -eq 0 ]

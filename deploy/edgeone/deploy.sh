#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
APP_DIR="${REPO_ROOT}/ts-redalert2"
STAGE_DIR="${EDGEONE_STAGE_DIR:-/tmp/ra2web-edgeone-pkg}"
DIST_DIR="${STAGE_DIR}/dist"
CHUNK_BYTES="${RA2_CHUNK_BYTES:-18874368}" # 18 MiB (< EdgeOne 25 MB single-file limit)
PROJECT_NAME="${EDGEONE_PROJECT_NAME:-ra2web}"
SKIP_BUILD=false
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=true ;;
    --dry-run) DRY_RUN=true ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--skip-build] [--dry-run]" >&2
      exit 1
      ;;
  esac
done

if [ "${SKIP_BUILD}" = false ]; then
  echo "=== 1. Building ts-redalert2 frontend ==="
  (cd "${APP_DIR}" && bun run build)
else
  echo "=== 1. Skipping bun run build (--skip-build) ==="
fi

echo "=== 2. Staging static assets to ${STAGE_DIR} ==="
rm -rf "${STAGE_DIR}"
mkdir -p "${DIST_DIR}"
cp "${SCRIPT_DIR}/edgeone.json" "${STAGE_DIR}/edgeone.json"
cp -a "${APP_DIR}/dist/." "${DIST_DIR}/"

if [ -n "${RA2_ONLINE_WS_URL:-}" ]; then
  echo "=== 2.1 Injecting onlineWsUrl into dist/config.ini ==="
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const wsUrl = process.argv[2];
    let text = fs.readFileSync(file, "utf8");
    if (/^onlineWsUrl\s*=/m.test(text)) {
      text = text.replace(/^onlineWsUrl\s*=.*$/m, `onlineWsUrl=${wsUrl}`);
    } else {
      text = text.replace(/^\[General\]\s*$/m, `[General]\nonlineWsUrl=${wsUrl}`);
    }
    fs.writeFileSync(file, text);
  ' "${DIST_DIR}/config.ini" "${RA2_ONLINE_WS_URL}"
fi

echo "=== 3. Gzip-9 compressing & chunking .mix files (<= $((CHUNK_BYTES / 1048576)) MiB/part) ==="
node -e '
  const fs = require("fs");
  const path = require("path");
  const zlib = require("zlib");
  const { execFileSync } = require("child_process");

  const v2Dir = process.argv[1];
  const chunkSize = Number(process.argv[2]);
  const manifestPath = path.join(v2Dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const chunks = {};

  const mixFiles = Object.keys(manifest.checksums).filter((name) => name.endsWith(".mix"));
  let origTotal = 0;
  let compTotal = 0;

  for (const name of mixFiles) {
    const srcPath = path.join(v2Dir, name);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing MIX file listed in manifest.json: ${srcPath}`);
    }
    const raw = fs.readFileSync(srcPath);
    origTotal += raw.length;
    const gz = zlib.gzipSync(raw, { level: 9 });
    compTotal += gz.length;

    const parts = [];
    for (let offset = 0, idx = 0; offset < gz.length; offset += chunkSize, idx++) {
      const partName = `${name}.${idx}.zpart`;
      const slice = gz.subarray(offset, Math.min(offset + chunkSize, gz.length));
      fs.writeFileSync(path.join(v2Dir, partName), slice);
      parts.push(partName);
    }
    chunks[name] = { encoding: "gzip", parts };
    fs.unlinkSync(srcPath);
    console.log(
      `  ${name.padEnd(16)} ${(raw.length / 1048576).toFixed(2).padStart(6)} MB -> ${(gz.length / 1048576).toFixed(2).padStart(6)} MB (${parts.length} part${parts.length > 1 ? "s" : ""})`
    );
  }

  manifest.chunks = chunks;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  console.log(
    `Total .mix: ${(origTotal / 1048576).toFixed(2)} MB -> ${(compTotal / 1048576).toFixed(2)} MB (saved ${Math.round((1 - compTotal / origTotal) * 100)}%)`
  );
' "${DIST_DIR}/cdn/game-res/v2" "${CHUNK_BYTES}"

echo "=== 4. Verifying EdgeOne Makers limits ==="
OVERSIZED="$(find "${DIST_DIR}" -type f -size +25M)"
if [ -n "${OVERSIZED}" ]; then
  echo "Error: found files exceeding EdgeOne 25MB single-file limit:" >&2
  echo "${OVERSIZED}" >&2
  exit 1
fi
FILE_COUNT="$(find "${DIST_DIR}" -type f | wc -l | tr -d ' ')"
if [ "${FILE_COUNT}" -gt 20000 ]; then
  echo "Error: file count (${FILE_COUNT}) exceeds 20,000 limit." >&2
  exit 1
fi
MAX_FILE="$(find "${DIST_DIR}" -type f -printf '%s %p\n' | sort -rn | awk 'NR==1{print}')"
echo "Total staged size: $(du -sh "${DIST_DIR}" | awk '{print $1}')"
echo "Total files: ${FILE_COUNT}"
echo "Largest file: ${MAX_FILE}"

echo "=== 5. Validating edgeone.json ==="
(cd "${STAGE_DIR}" && edgeone validate)

if [ "${DRY_RUN}" = true ]; then
  echo "Dry run complete: ${STAGE_DIR}"
  exit 0
fi

echo "=== 6. Deploying to EdgeOne Makers (China Mainland) ==="
cd "${STAGE_DIR}"
EDGEONE_PAGES_API_REGION=china EDGEONE_PAGES_ZONE_ID=zone-3yllcgojtew2 \
  edgeone makers deploy -n "${PROJECT_NAME}" -a chinese-mainland -e production --json

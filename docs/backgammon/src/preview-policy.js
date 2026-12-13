// 検証用。realm ごとに起動時から JS 探索・評価を拒否する。
let preview = false;

export function requireWasmForPreview() {
  preview = true;
}

export function isWasmPreview() {
  return preview;
}

export function assertLegacyAllowed(operation) {
  if (preview) throw new Error(`WASM preview: JS engine path blocked (${operation})`);
}

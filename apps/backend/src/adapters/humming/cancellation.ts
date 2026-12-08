export function abortSearch(): DOMException {
  return new DOMException("哼唱搜尋已取消。", "AbortError");
}

export function checkCancellation(flag?: Int32Array): void {
  if (flag && Atomics.load(flag, 0)) throw abortSearch();
}

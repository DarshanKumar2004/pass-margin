// Carries what one page worked out to the next one, inside the browser. Small things wait in session storage, a recording in IndexedDB.
const KEY = 'pass-margin-handoff';
const files = () => new Promise((yes, no) => {
  const open = indexedDB.open('pass-margin', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('files');
  open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error);
});
const act = async (mode, f) => {
  const db = await files();
  try { return await new Promise((yes, no) => { const t = db.transaction('files', mode), r = f(t.objectStore('files')); t.oncomplete = () => yes(r.result); t.onerror = t.onabort = () => no(t.error); }); } finally { db.close(); }
};

/** Opens another page with something to start from. A recording that does not fit in the browser's storage is left behind. */
export async function hand(to, what, file) {
  let kept = false;
  if (file) kept = await act('readwrite', s => s.put({ file, name: file.name }, 'recording')).then(() => true, () => false);
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...what, to, file: kept })); } catch { /* a private window: the page opens empty */ }
  location.href = to;
}
/** What was handed to this page, once. */
export async function receive(page) {
  let what;
  try { what = JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; }
  if (what?.to !== page) return null;
  sessionStorage.removeItem(KEY);
  if (what.file) {
    const kept = await act('readonly', s => s.get('recording')).catch(() => null);
    what.file = kept ? new File([kept.file], kept.name) : null;
    act('readwrite', s => s.clear()).catch(() => {});
  }
  return what;
}

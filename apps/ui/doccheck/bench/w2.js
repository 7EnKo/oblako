window.__w = async () => {
  const buf = await (await fetch('./big-doc.docx')).arrayBuffer();
  return await new Promise((resolve) => {
    let w;
    try { w = new Worker(new URL('./w.js', import.meta.url), { type: 'module' }); }
    catch (e) { resolve({ make: String(e && e.message || e) }); return; }
    const t = performance.now();
    w.onmessage = (e) => resolve(Object.assign({ ms: Math.round(performance.now() - t) }, e.data));
    w.onerror = (e) => resolve({ onerror: String(e && e.message || e), ms: Math.round(performance.now() - t) });
    w.postMessage({ buf }, [buf]);
    setTimeout(() => resolve({ timeout: true }), 15000);
  });
};

import { useEffect, useState } from "react";

export function useOfflineShell() {
  const [state, setState] = useState<{ ready: boolean; waiting?: ServiceWorker; error: boolean; updateError: boolean }>({ ready: false, error: false, updateError: false });
  useEffect(() => {
    if (!import.meta.env.PROD || !("serviceWorker" in navigator) || !window.isSecureContext) return;
    let disposed = false, failed = false, registration: ServiceWorkerRegistration | undefined;
    const workers = new Map<ServiceWorker, () => void>();
    const refresh = () => { if (!disposed && registration) setState({ ready: registration.active?.state === "activated", waiting: registration.waiting ?? undefined, error: failed && !registration.active, updateError: failed && !!registration.active }); };
    function watch() {
      const worker = registration?.installing;
      if (worker && !workers.has(worker)) {
        failed = false; let installed = false;
        const changed = () => { if (worker.state === "installed" || worker.state === "activating" || worker.state === "activated") installed = true; if (worker.state === "redundant" && !installed) failed = true; refresh(); };
        workers.set(worker, changed); worker.addEventListener("statechange", changed); changed();
      }
      refresh();
    }
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { updateViaCache: "none" }).then((value) => {
      if (disposed) return;
      registration = value; registration.addEventListener("updatefound", watch); navigator.serviceWorker.addEventListener("controllerchange", refresh); watch();
    }).catch(() => { if (!disposed) setState({ ready: false, error: true, updateError: false }); });
    return () => { disposed = true; registration?.removeEventListener("updatefound", watch); navigator.serviceWorker.removeEventListener("controllerchange", refresh); for (const [worker, listener] of workers) worker.removeEventListener("statechange", listener); };
  }, []);
  return state;
}

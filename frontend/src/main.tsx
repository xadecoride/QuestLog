import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "@/App";
import { installVaultLifecycle } from "@/lib/vault/mobile-lifecycle";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@/index.css";

// Forward Android back/pause and browser pagehide/visibility signals to the
// vault lifecycle registry (atom 6.3.02). No handlers registered yet means
// these listeners are cheap no-ops; components opt in via registerVaultFlush.
installVaultLifecycle(window);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

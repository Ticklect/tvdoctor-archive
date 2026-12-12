import React, { useEffect } from "react";
import { hydrateRoot } from "react-dom/client";
import { PublicRecoveryDocument } from "./public-recovery.jsx";

const root = document.getElementById("root");
function HydratedRecovery() {
  useEffect(() => { root.dataset.hydrated = "true"; }, []);
  return <PublicRecoveryDocument variant={root.dataset.variant} />;
}
hydrateRoot(root, <HydratedRecovery />);

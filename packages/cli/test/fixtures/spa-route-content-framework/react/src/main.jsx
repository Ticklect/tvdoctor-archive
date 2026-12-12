import React from "react";
import { createRoot } from "react-dom/client";
import { SpaContentProbe } from "./probe.jsx";

const scenario = location.pathname.split("/")[1] ?? "broken";
createRoot(document.getElementById("root")).render(<SpaContentProbe scenario={scenario} />);

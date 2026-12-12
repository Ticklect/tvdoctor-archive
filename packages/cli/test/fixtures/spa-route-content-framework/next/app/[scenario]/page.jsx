import React from "react";
import { SpaContentProbe } from "../probe.jsx";

export const dynamic = "force-dynamic";
export default async function Page({ params }) {
  const { scenario } = await params;
  return <SpaContentProbe scenario={scenario} />;
}

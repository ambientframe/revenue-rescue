import { NextResponse } from "next/server";
import { readSnapshot } from "@/lib/domain/store";

export const dynamic = "force-dynamic";

export async function GET() {
  const { snapshot, store } = readSnapshot();
  return NextResponse.json({ ...snapshot, downstreamOk: store.downstreamOk });
}

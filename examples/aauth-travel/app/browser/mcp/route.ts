import { close, serve } from "@/lib/browser-search";
import { recorded } from "@/lib/demo/wire";

export async function POST(request: Request) {
  return recorded("Browser", request, () => serve(request));
}

export async function DELETE(request: Request) {
  return close(request);
}

// Streamable HTTP lets a server refuse the standalone event stream.
export async function GET() {
  return new Response(null, {
    status: 405,
    headers: { allow: "POST, DELETE" },
  });
}

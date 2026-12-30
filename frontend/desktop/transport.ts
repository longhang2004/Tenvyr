import { invoke } from "@tauri-apps/api/core";

type Reply = { status: number; body: string };

export async function gatewayRequest(path: string, options: RequestInit): Promise<Response> {
  const { method, body, signal } = options;
  signal?.throwIfAborted();
  const request = invoke<Reply>("gateway_request", { path, method, body: body ?? null });
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    const reply = await Promise.race([request, cancelled]);
    return new Response(reply.body, { status: reply.status });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

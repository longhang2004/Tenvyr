export function gatewayRequest(url: string, options: RequestInit): Promise<Response> {
  return fetch(url, options);
}

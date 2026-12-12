// DSH 0.3 supplies the authenticated peer to the route. Older hosts
// make the same decision through their connection service.
export function ownerRejection(connection, req, peer) {
  if (peer !== undefined) return peer?.principal?.kind === 'owner' && peer.signal?.aborted === false ? undefined : 403;
  return typeof connection?.requestRejection === 'function' ? connection.requestRejection(req) : 503;
}

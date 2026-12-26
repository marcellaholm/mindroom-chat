// The provisional archive exposes the UI but omits the Matrix account declarations.
// Use the API contract for fake responses until the package can supply this type.
export type MatrixAccountStatus = {
  available: boolean;
  reason: string | null;
  state: 'disconnected' | 'pending' | 'connected' | 'reconnect';
  user_id: string | null;
  challenge: {
    verification_uri: string;
    verification_uri_complete: string | null;
    user_code: string;
    expires_at: string;
  } | null;
  error: string | null;
};

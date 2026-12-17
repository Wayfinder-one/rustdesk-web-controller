// Deployment defaults for the web client.
//
// The Docker image's entrypoint replaces this file at container start from the
// RUSTDESK_SERVER / RUSTDESK_RELAY / RUSTDESK_KEY environment variables. An
// empty object makes the client use its built-in defaults.
window.__RUSTDESK_WEB_DEFAULTS__ = {};

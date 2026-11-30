/* Deployment settings. Empty here, which means the demo with synthetic data. A deployment replaces this
   file, for example:  window.TESSERA_CONFIG = { mode: 'live', apiBase: 'https://api.example-hospital.org' };
   The app and the API must share a registrable domain (app.x.org and api.x.org) so the SameSite=Strict
   session cookie is sent. */
window.TESSERA_CONFIG = window.TESSERA_CONFIG || {};

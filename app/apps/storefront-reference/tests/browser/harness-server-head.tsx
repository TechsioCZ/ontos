/**
 * The framework's server rendering collects the head of a page to write it into `<head>` and renders nothing where the
 * head component stands. `react-helmet-async` alone would write its tags there, so the harness's server side uses this.
 */
export const Helmet = (): null => null;

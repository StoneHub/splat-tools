/**
 * Optional Cloudflare Worker redirector for legacy subdomains if not configured
 * directly via Cloudflare Zone Redirect Rules.
 *
 * Routes:
 *   merge.monroes.space/*  -> https://tools.monroes.space/merge/*
 *   flight.monroes.space/* -> https://tools.monroes.space/flight/*
 */
export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    let targetPrefix: string | null = null;
    if (host === 'merge.monroes.space') targetPrefix = '/merge';
    else if (host === 'flight.monroes.space') targetPrefix = '/flight';

    if (!targetPrefix) {
      return new Response('Not Found', { status: 404 });
    }

    const suffix = url.pathname === '/' ? '' : url.pathname;
    const destination = `https://tools.monroes.space${targetPrefix}${suffix}${url.search}`;
    return Response.redirect(destination, 301);
  }
};

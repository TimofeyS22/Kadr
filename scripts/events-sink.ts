/** Enable the same-origin reliability counter in an explicitly configured VPS build. */
export function withEvents(html: string, enabled: boolean): string {
  return enabled ? html.replace('</head>', '  <meta name="kadr-reliability" content="1" />\n  </head>') : html;
}

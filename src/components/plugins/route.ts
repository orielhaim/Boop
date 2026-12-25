export function pluginRoute(id: string) {
  return { pathname: "/settings/plugins/[id]", params: { id } } as const;
}

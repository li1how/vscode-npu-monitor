export function normalizeModelName(model: string | null | undefined): string | undefined {
  return model?.trim() || undefined;
}

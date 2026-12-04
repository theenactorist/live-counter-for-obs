export const TYPES: Record<string, string>;
export function startSiteServer(options?: { port?: number; root?: string }): Promise<{
  port: number;
  origin: string;
  close: () => Promise<void>;
}>;

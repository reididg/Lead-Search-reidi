export interface Candidate {
  source: 'osm' | 'google';
  ref: string;               // osm: "node/123", google: place_id
  city: string;
  category: string;
  name: string;
  website?: string;
  phone?: string;
  email?: string;
  whatsapp?: string;
  address?: string;
}

export type FetchFn = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown>; arrayBuffer?(): Promise<ArrayBuffer>; headers?: { get(name: string): string | null } }>;

export class SourceError extends Error {
  constructor(public source: string, message: string, public status?: number) { super(message); this.name = 'SourceError'; }
}

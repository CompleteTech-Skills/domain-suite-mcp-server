import { z } from 'zod';
import { result } from '../base.js';

// A registrar's public boolean does not establish that it queried a registry.
// Keep the provider's actual answer and let the shared evidence rules decide.
export function registrar(domain: string, available: boolean, premium?: boolean) {
  return result(domain, available ? premium ? 'premium' : 'available' : 'unavailable',
    'registrar', 'Registrar response. Registry freshness is unspecified.');
}

export const named = z.object({ domain: z.string() });
export const currency = z.string().regex(/^[A-Z]{3}$/);
export const post = (body: object, token: string): RequestInit => ({
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

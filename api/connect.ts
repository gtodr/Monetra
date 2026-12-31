/* Monetra — deployment entry for /api/connect (Vercel Functions): connecting a visitor's OpenRouter account */
import { deployedConfig } from '../server/config.ts';
import { serve } from '../server/http.ts';

const handle = (request: Request) => serve(request, deployedConfig(process.env));

export const GET = handle;
export const POST = handle;
export const DELETE = handle;

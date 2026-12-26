import * as z from 'zod';

export const NoteBody = z.string().trim().min(1).max(20_000);
export const TodoTitle = z.string().trim().min(1).max(500);
export const DateString = z.iso.date().describe('YYYY-MM-DD');

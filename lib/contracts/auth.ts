import { z } from 'zod';
import { Email, Password, RelativePath } from './primitives';

/** Body of POST /api/v1/auth/login. */
export const LoginInput = z.object({
  email: Email,
  password: Password,
  redirectTo: RelativePath.optional(),
});
export type LoginInput = z.infer<typeof LoginInput>;

/** Body of POST /api/v1/auth/logout (no fields today, but still parsed). */
export const LogoutInput = z.object({}).strict();
export type LogoutInput = z.infer<typeof LogoutInput>;

export const LoginResult = z.object({
  ok: z.literal(true),
  redirectTo: z.string(),
});
export type LoginResult = z.infer<typeof LoginResult>;

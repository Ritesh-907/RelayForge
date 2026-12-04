import { z } from "zod";

export const signupSchema = z.object({
  email: z.string().trim().email().max(255).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(120),
  tenantName: z.string().trim().min(1).max(120).optional()
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(255).transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(128),
  tenantId: z.string().trim().min(1).max(64).optional()
});

export const refreshSchema = z.object({
  refreshToken: z.string().trim().min(1).max(512)
});

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120)
});

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

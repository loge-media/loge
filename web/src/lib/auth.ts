// better-auth's browser client: sign in by user name, sign out.
import { usernameClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({ basePath: "/api/auth", plugins: [usernameClient()] });

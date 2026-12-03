import NextAuth from 'next-auth';
import Google from 'next-auth/providers/google';
import { resolveRole } from '@/utils/userRoles';

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    // Operator sign-in (main app). Identity only: Gmail and Drive run on the
    // app's own Google connection (utils/googleConnection — the truthseeker
    // account linked on Accounting → Costs), never on the signed-in user's
    // Google account, so the sign-in holds no mailbox or Drive access.
    Google({
      authorization: { params: { scope: 'openid email profile' } },
    }),
    // Stakeholder "viewer" sign-in (occupancy page only). Bare-minimum identity
    // scopes — no Gmail/Drive — so there's no sensitive-scope consent, no
    // "unverified app" warning, and it doesn't count against the OAuth user cap.
    // Same underlying OAuth client; callback path is /api/auth/callback/google-viewer.
    Google({
      id: 'google-viewer',
      name: 'Google',
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
      authorization: { params: { scope: 'openid email profile' } },
    }),
  ],
  pages: { signIn: '/login' },
  callbacks: {
    async signIn({ user }) {
      // Reject anyone who has no role (app_users / ADMIN_EMAILS)
      return (await resolveRole(user.email)) !== null;
    },
    async jwt({ token, user }) {
      // Re-checked on EVERY request, not just at sign-in, so removing someone
      // or changing their role on /admin/users lands within a minute (the
      // lookup is cached for 60 s). No role any more → null ends the session.
      const role = await resolveRole(user?.email ?? token.email);
      if (!role) return null;
      token.role = role;
      // Sessions from before 3 Dec 2026 still carry the Google tokens the old
      // sign-in stored; drop them on the next request.
      delete token.accessToken;
      delete token.refreshToken;
      return token;
    },
    async session({ session, token }) {
      if (token.role) {
        (session.user as unknown as Record<string, unknown>).role = token.role;
      }
      return session;
    },
  },
});

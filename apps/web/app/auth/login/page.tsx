import { headers } from 'next/headers';
import LoginForm from '@/components/local/shared/LoginForm';
import PlatformLoginForm from '@/components/local/auth/PlatformLoginForm';
import { getPublicCustomizationServer } from '@/lib/api/services/customizationService';
import { buildThemeCss } from '@/lib/utils/colorUtils';
import { isPlatformHost } from '@/lib/utils/host';

export default async function LoginPage() {
  const headersList = await headers();
  const host = (headersList.get('host') || '').split(':')[0];
  const customization = await getPublicCustomizationServer(host);
  const themeStyle = buildThemeCss(customization);

  return (
    <>
      {/* Inject theme CSS server-side — zero flash on login page */}
      <style dangerouslySetInnerHTML={{ __html: themeStyle }} />
      {/* New design (with the sign-up link) only on the admin/platform host;
          each company keeps its own branded sign-in */}
      {isPlatformHost(host) ? (
        <PlatformLoginForm customization={customization} />
      ) : (
        <LoginForm customization={customization} />
      )}
    </>
  );
}

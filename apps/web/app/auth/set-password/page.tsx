import { headers } from 'next/headers';
import SetPasswordForm from '@/components/local/auth/SetPasswordForm';
import { getPublicCustomizationServer } from '@/lib/api/services/customizationService';
import { buildThemeCss } from '@/lib/utils/colorUtils';
import { isPlatformHost } from '@/lib/utils/host';

export default async function SetPasswordPage() {
  const headersList = await headers();
  const host = (headersList.get('host') || '').split(':')[0];
  const customization = await getPublicCustomizationServer(host);

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: buildThemeCss(customization) }} />
      <SetPasswordForm customization={customization} platform={isPlatformHost(host)} />
    </>
  );
}

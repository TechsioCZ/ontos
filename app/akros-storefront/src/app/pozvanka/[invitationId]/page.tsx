import { InvitationForm } from "./invitation-form";

export const metadata = {
  referrer: "no-referrer",
  robots: { follow: false, index: false },
  title: "Pozvánka do firemního účtu",
} as const;

const InvitationPage = async ({ params }: { params: Promise<{ invitationId: string }> }) => {
  const { invitationId } = await params;
  // Enrollment is a B2C operation. Only the deployed seller's retail origin can receive a new password.
  const retail = process.env.AKROS_RETAIL_ORIGIN;
  const registration = retail === undefined ? undefined : new URL("/cs/registrace", retail).href;
  return (
    <section className="sf-auth-page">
      <div className="sf-auth-card">
        <h1>Pozvánka do firemního účtu</h1>
        <InvitationForm
          invitationId={invitationId}
          key={invitationId}
          registration={registration}
        />
      </div>
    </section>
  );
};

export default InvitationPage;

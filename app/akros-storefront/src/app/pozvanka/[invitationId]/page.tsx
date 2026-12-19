import { InvitationForm } from "./invitation-form";

export const metadata = {
  referrer: "no-referrer",
  robots: { follow: false, index: false },
  title: "Pozvánka do firemního účtu",
} as const;

const InvitationPage = async ({ params }: { params: Promise<{ invitationId: string }> }) => {
  const { invitationId } = await params;
  return (
    <section className="sf-auth-page">
      <div className="sf-auth-card">
        <h1>Pozvánka do firemního účtu</h1>
        <InvitationForm invitationId={invitationId} key={invitationId} />
      </div>
    </section>
  );
};

export default InvitationPage;

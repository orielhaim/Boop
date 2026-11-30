import { MarmotInbox } from "@/components/messages/marmot-inbox";
import { FeatureScreen } from "@/components/navigation/feature-screen";

export default function Chats() {
  return (
    <FeatureScreen feature="chats">
      <MarmotInbox />
    </FeatureScreen>
  );
}

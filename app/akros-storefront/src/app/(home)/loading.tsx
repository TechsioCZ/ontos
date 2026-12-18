import { RouteLoading } from "@/components/route-loading";
import { HomeRouteSkeleton } from "@/components/route-skeletons";

const Loading = () => (
  <RouteLoading>
    <HomeRouteSkeleton />
  </RouteLoading>
);

export default Loading;

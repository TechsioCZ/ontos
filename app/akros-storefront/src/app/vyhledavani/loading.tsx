import { RouteLoading } from "@/components/route-loading";
import { SearchRouteSkeleton } from "@/components/route-skeletons";

const Loading = () => (
  <RouteLoading>
    <SearchRouteSkeleton />
  </RouteLoading>
);

export default Loading;

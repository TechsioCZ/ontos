import { makeCoreSearchProjectionStoreLive } from '@app/core-runtime';

import { productTitleProjectionRegistration } from './product-title-registration.ts';

export const productTitleProjectionStoreLive = makeCoreSearchProjectionStoreLive([productTitleProjectionRegistration]);

/*
 * What Storefront Registry records about one Storefront Client: the Storefront application it serves and the Selling
 * Legal Entities it may sell for. Allowed Channels, lifecycle and effective interval stay Registry's own answers.
 */
export interface StorefrontClientBinding {
  readonly sellingLegalEntityIds: readonly string[];
  readonly storefrontAppId: string;
}

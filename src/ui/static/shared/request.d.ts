export function createRequest<Details, Result>(
  save: (id: string, details: Details) => Promise<Result>,
): { readonly unsure: boolean; run(details: Details): Promise<Result> };

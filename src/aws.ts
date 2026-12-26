/**
 * AWS: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/. A machine shuts itself down on time, and
 * AWS then deletes it, because it was made that way.
 */
import { AwsV4Signer } from "aws4fetch";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  addressOf,
  type Cloud,
  CloudError,
  DISK_GB,
  firstStart,
  makeOnce,
  millionths,
  MONTH_HOURS,
  type Provider,
  send,
} from "./clouds.ts";

/** With CPUs that never cost extra for being busy, unlike AWS's smaller ones. */
const SIZES = [
  { size: "c7i.large", cpus: 2, memoryGb: 4 },
  { size: "c7i.xlarge", cpus: 4, memoryGb: 8 },
  { size: "c7i.2xlarge", cpus: 8, memoryGb: 16 },
  { size: "c7i.4xlarge", cpus: 16, memoryGb: 32 },
  { size: "c7i.8xlarge", cpus: 32, memoryGb: 64 },
];
/** Dollars per hour: https://aws.amazon.com/vpc/pricing/, 2026-12-26. */
const ADDRESS_PRICE = 0.005;
const GROUP = "roamspace";
/** Canonical keeps the number of its newest image here. */
const IMAGE = "resolve:ssm:/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id";
const DAY_MS = 24 * 3_600_000;
/** AWS says these with a status that normally leaves open what happened. */
const NOT_MADE = ["InsufficientInstanceCapacity", "InsufficientHostCapacity", "InsufficientCapacity"];

const Products = Schema.Struct({ PriceList: Schema.Array(Schema.String) });
const Product = Schema.fromJsonString(
  Schema.Struct({
    product: Schema.Struct({
      attributes: Schema.Struct({ usagetype: Schema.optionalKey(Schema.String) }),
    }),
    terms: Schema.Struct({
      OnDemand: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            priceDimensions: Schema.Record(
              Schema.String,
              Schema.Struct({ pricePerUnit: Schema.Struct({ USD: Schema.optionalKey(Schema.String) }) }),
            ),
          }),
        ),
      ),
    }),
  }),
);
// The service makes an adapter for each look at a machine.
const priceLists = new Map<
  string,
  { readonly prices: ReadonlyArray<number | null>; readonly until: number }
>();

/** The first one, from answers whose fields never hold markup. */
const field = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1];

const connect = Effect.fn("aws.connect")(function* (key: string, region: string) {
  const http = yield* HttpClient.HttpClient;
  const provide = Effect.provideService(HttpClient.HttpClient, http);
  const setting = (name: string) => new RegExp(`^\\s*${name}\\s*=\\s*(\\S+)\\s*$`, "mu").exec(key)?.[1];
  const accessKeyId = setting("aws_access_key_id");
  const secretAccessKey = setting("aws_secret_access_key");
  if (accessKeyId === undefined || secretAccessKey === undefined)
    return yield* new CloudError({
      detail: "AWS needs a file with the lines `aws_access_key_id = …` and `aws_secret_access_key = …`.",
      refused: true,
    });
  if (!/^(?!cn-|us-gov-)[a-z]{2}(?:-[a-z]+)+-\d+$/u.test(region))
    return yield* new CloudError({ detail: `${region} is no region, such as eu-central-1.`, refused: true });

  const post = Effect.fnUntraced(function* (input: {
    readonly service: string;
    readonly host: string;
    readonly region: string;
    readonly body: string;
    readonly type: string;
    readonly headers?: Record<string, string>;
  }) {
    const url = `https://${input.host}/`;
    const signed = yield* Effect.tryPromise({
      try: () =>
        new AwsV4Signer({
          ...{ method: "POST", url, body: input.body, headers: input.headers ?? {} },
          ...{ accessKeyId, secretAccessKey, service: input.service, region: input.region },
        }).sign(),
      catch: (cause) => new CloudError({ detail: "Could not sign what to ask AWS.", refused: true, cause }),
    });
    const request = HttpClientRequest.make("POST")(url, {
      headers: Object.fromEntries(signed.headers.entries()),
    });
    return yield* send("AWS", HttpClientRequest.bodyText(request, input.body, input.type));
  });
  /** Answers with XML, or with undefined if the error is in `accept`. */
  const ec2 = Effect.fnUntraced(function* (
    action: string,
    values: Record<string, string>,
    accept: ReadonlyArray<string> = [],
  ) {
    const { status, text } = yield* post({
      service: "ec2",
      host: `ec2.${region}.amazonaws.com`,
      region,
      body: new URLSearchParams({ Action: action, Version: "2016-11-15", ...values }).toString(),
      type: "application/x-www-form-urlencoded; charset=utf-8",
    });
    if (status >= 200 && status <= 299) return text;
    const code = field(text, "Code");
    if (code !== undefined && accept.includes(code)) return undefined;
    return yield* new CloudError({
      detail: `AWS answered: ${field(text, "Message") ?? `HTTP ${status}`}${code === undefined ? "" : ` (${code})`}`,
      refused:
        (status < 500 && status !== 408 && status !== 409) || (code !== undefined && NOT_MADE.includes(code)),
    });
  });

  const find = Effect.fnUntraced(function* (name: string) {
    let page: string | undefined;
    do {
      const xml: string = (yield* ec2("DescribeInstances", {
        // Unlike its name, nobody can change this.
        "Filter.1.Name": "client-token",
        "Filter.1.Value.1": name,
        // One that is shutting down costs nothing anymore, and cannot come back.
        "Filter.2.Name": "instance-state-name",
        "Filter.2.Value.1": "pending",
        "Filter.2.Value.2": "running",
        "Filter.2.Value.3": "stopping",
        "Filter.2.Value.4": "stopped",
        ...(page === undefined ? {} : { NextToken: page }),
      }))!;
      const id = field(xml, "instanceId");
      if (id !== undefined) return id;
      // A page can be empty while the next one is not.
      page = field(xml, "nextToken") || undefined;
    } while (page !== undefined);
    return undefined;
  }, provide);
  /** The group that lets SSH in. The owner can make it stricter afterwards. */
  const letIn = Effect.gen(function* () {
    const look = Effect.map(
      ec2("DescribeSecurityGroups", { "Filter.1.Name": "group-name", "Filter.1.Value.1": GROUP }),
      (xml) => ({ id: field(xml!, "groupId"), open: /<ipPermissions>\s*<item>/u.test(xml!) }),
    );
    let group = yield* look;
    if (group.id === undefined) {
      const made = yield* ec2(
        "CreateSecurityGroup",
        { GroupName: GROUP, GroupDescription: "SSH to machines that roamspace rents" },
        // Someone else can have made it meanwhile.
        ["InvalidGroup.Duplicate"],
      );
      const id = made === undefined ? undefined : field(made, "groupId");
      for (let attempt = 0; id !== undefined && !group.open; attempt += 1) {
        const rule = {
          GroupId: id,
          "IpPermissions.1.IpProtocol": "tcp",
          "IpPermissions.1.FromPort": "22",
          "IpPermissions.1.ToPort": "22",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
        };
        // AWS can still say this about a new group for a while.
        const done = yield* ec2("AuthorizeSecurityGroupIngress", rule, attempt < 24 ? ["InvalidGroup.NotFound"] : []);
        if (done === undefined) yield* Effect.sleep("5 seconds");
        else group = { id, open: true };
      }
    }
    // Another rental can have made it just now.
    for (let attempt = 0; !group.open && attempt < 6; attempt += 1) {
      yield* Effect.sleep("5 seconds");
      group = yield* look;
    }
    if (group.id === undefined)
      return yield* new CloudError({ detail: `AWS does not show the security group ${GROUP}.` });
    // The owner can have closed it, so it is not opened again.
    if (!group.open)
      return yield* new CloudError({
        detail: `The security group ${GROUP} at AWS lets nobody in. Let in port 22 from this machine, or delete the group.`,
      });
    return group.id;
  }).pipe(
    // There is no machine yet, whatever went wrong.
    Effect.mapError(({ detail }) => new CloudError({ detail, refused: true })),
  );
  const make = Effect.fnUntraced(function* (input: Parameters<Cloud["create"]>[0], group: string) {
    const { name, size, seconds, boot } = input;
    const xml = yield* ec2("RunInstances", {
      ClientToken: name,
      ImageId: IMAGE,
      ...(size === undefined ? {} : { InstanceType: size }),
      MinCount: "1",
      MaxCount: "1",
      // Together with the timer of `firstStart`, this ends the costs.
      InstanceInitiatedShutdownBehavior: "terminate",
      UserData: Buffer.from(firstStart(boot, seconds)).toString("base64"),
      "SecurityGroupId.1": group,
      "BlockDeviceMapping.1.DeviceName": "/dev/sda1",
      "BlockDeviceMapping.1.Ebs.VolumeSize": String(DISK_GB),
      "BlockDeviceMapping.1.Ebs.VolumeType": "gp3",
      "BlockDeviceMapping.1.Ebs.DeleteOnTermination": "true",
      // Not for what runs in the container.
      "MetadataOptions.HttpTokens": "required",
      "MetadataOptions.HttpPutResponseHopLimit": "1",
      "TagSpecification.1.ResourceType": "instance",
      "TagSpecification.1.Tag.1.Key": "Name",
      "TagSpecification.1.Tag.1.Value": name,
    });
    const id = field(xml!, "instanceId");
    if (id === undefined) return yield* new CloudError({ detail: "AWS's answer was unreadable." });
    return id;
  });

  /** The highest price in dollars of what matches. Null if AWS has none. */
  const priceOf = Effect.fnUntraced(function* (filters: Record<string, string>) {
    const { status, text } = yield* post({
      service: "pricing",
      host: "api.pricing.us-east-1.amazonaws.com",
      region: "us-east-1",
      type: "application/x-amz-json-1.1",
      headers: { "x-amz-target": "AWSPriceListService.GetProducts" },
      body: JSON.stringify({
        ServiceCode: "AmazonEC2",
        FormatVersion: "aws_v1",
        Filters: Object.entries({ ...filters, regionCode: region, locationType: "AWS Region" }).map(([Field, Value]) => ({
          ...{ Type: "TERM_MATCH", Field, Value },
        })),
      }),
    });
    if (status !== 200)
      return yield* new CloudError({ detail: `AWS did not tell its prices: ${text.slice(0, 300)}` });
    const unreadable = Effect.mapError(
      (cause) => new CloudError({ detail: "AWS's price list was unreadable.", cause }),
    );
    const { PriceList } = yield* Schema.decodeEffect(Schema.fromJsonString(Products))(text).pipe(unreadable);
    const products = yield* Effect.forEach(PriceList, (one) => Schema.decodeEffect(Product)(one)).pipe(unreadable);
    const found = products
      // A disk that is kept in two places, for twice the price.
      .filter(({ product }) => !product.attributes.usagetype?.includes("MULTI_AZ"))
      .flatMap(({ terms }) => Object.values(terms.OnDemand ?? {}))
      .flatMap(({ priceDimensions }) => Object.values(priceDimensions))
      .map(({ pricePerUnit }) => Number(pricePerUnit.USD))
      .filter((price) => price > 0);
    return found.length === 0 ? null : Math.max(...found);
  });
  /** For each of `SIZES`, with its disk and address. */
  const prices = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const known = priceLists.get(region);
    if (known !== undefined && now < known.until) return known.prices;
    const disk = yield* priceOf({ productFamily: "Storage", volumeApiName: "gp3" });
    const all = yield* Effect.forEach(SIZES, ({ size }) =>
      Effect.map(
        priceOf({
          instanceType: size,
          operatingSystem: "Linux",
          tenancy: "Shared",
          preInstalledSw: "NA",
          capacitystatus: "Used",
        }),
        (price) =>
          price === null || disk === null
            ? null
            : millionths(price + (DISK_GB * disk) / MONTH_HOURS + ADDRESS_PRICE),
      ),
    );
    if (disk !== null) priceLists.set(region, { prices: all, until: now + DAY_MS });
    return all;
  });

  return {
    create: (input) =>
      Effect.flatMap(letIn, (group) => makeOnce(make(input, group), find(input.name))).pipe(
        Effect.map((id) => ({ id, seconds: input.seconds })),
        provide,
      ),
    offers: Effect.map(prices, (all) => ({
      currency: "$",
      offers: SIZES.map((one, i) => ({
        ...one,
        price: all[i] ?? null,
        unavailable: all[i] == null ? `AWS has no price for it in ${region}.` : null,
      })),
      left: null,
      withoutTraffic: true,
    })).pipe(provide),
    address: (id) =>
      ec2("DescribeInstances", { "InstanceId.1": id }).pipe(
        Effect.flatMap((xml) =>
          addressOf("AWS", field(xml!, "ipAddress")),
        ),
        provide,
      ),
    find,
    remove: (id) =>
      Effect.gen(function* () {
        // AWS can also say this about one that it has only just made.
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const ended = yield* ec2("TerminateInstances", { "InstanceId.1": id }, ["InvalidInstanceID.NotFound"]);
          if (ended !== undefined) return;
          yield* Effect.sleep("5 seconds");
        }
      }).pipe(provide),
  } satisfies Cloud as Cloud;
});

export const aws: Provider = {
  region: "a region, such as eu-central-1 or us-east-1",
  // Null once a real machine there was seen to end by itself.
  ownerOnly:
    "Nobody has tried it with a real account yet. A machine there should end by itself on time, but look at AWS's website if this machine was off.",
  connect,
};

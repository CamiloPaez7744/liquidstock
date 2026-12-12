import { describe, expect, it } from "vitest";
import { buildCloudinarySignature, getCloudinaryConfig } from "../cloudinary.js";

describe("Cloudinary media configuration & signature", () => {
  it("strips accidental surrounding quotes, whitespace, and folder slashes", () => {
    const cfg = getCloudinaryConfig({
      CLOUDINARY_CLOUD_NAME: ' "demo_cloud" ',
      CLOUDINARY_API_KEY: " '123456789' ",
      CLOUDINARY_API_SECRET: ' "my_secret_key" ',
      CLOUDINARY_FOLDER: " /liquistock/bar/ ",
    });

    expect(cfg).toEqual({
      cloudName: "demo_cloud",
      apiKey: "123456789",
      apiSecret: "my_secret_key",
      folder: "liquistock/bar",
    });
  });

  it("supports CLOUDINARY_URL fallback when individual env vars are absent", () => {
    const cfg = getCloudinaryConfig({
      CLOUDINARY_URL: "cloudinary://987654321:sec_abc123@mycloud",
    });

    expect(cfg).toEqual({
      cloudName: "mycloud",
      apiKey: "987654321",
      apiSecret: "sec_abc123",
      folder: "liquistock",
    });
  });

  it("computes alphabetical SHA-1 upload signature matching Cloudinary spec", () => {
    // Official Cloudinary doc example: eager + public_id + timestamp + secret "abcd"
    const sig = buildCloudinarySignature(
      {
        timestamp: "1315060510",
        public_id: "sample_image",
        eager: "w_400,h_300,c_pad|w_260,h_200,c_crop",
      },
      "abcd",
    );
    expect(sig).toBe("bfd09f95f331f558cbd1320e67aa8d488770583e");
  });
});

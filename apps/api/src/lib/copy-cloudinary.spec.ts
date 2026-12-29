import { parseAssetUrl } from '../../scripts/copy-cloudinary';

describe('copy-cloudinary URL parsing', () => {
  it('drops the version and the image extension', () => {
    expect(parseAssetUrl('https://res.cloudinary.com/old/image/upload/v1700000000/groups/g1/entities/e1/logo.png')).toEqual({
      url: 'https://res.cloudinary.com/old/image/upload/v1700000000/groups/g1/entities/e1/logo.png',
      resourceType: 'image',
      publicId: 'groups/g1/entities/e1/logo',
    });
  });
  it('keeps the extension on raw files', () => {
    expect(parseAssetUrl('https://res.cloudinary.com/old/raw/upload/v12/groups/g1/docs/statement.pdf')?.publicId).toBe('groups/g1/docs/statement.pdf');
  });
  it('works without a version and ignores anything that is not a Cloudinary upload URL', () => {
    expect(parseAssetUrl('https://res.cloudinary.com/old/video/upload/groups/g1/v.mp4')?.publicId).toBe('groups/g1/v');
    expect(parseAssetUrl('https://example.com/x.png')).toBeNull();
  });
});

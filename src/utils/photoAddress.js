// How the page address names the open photo.

// Public addresses are already shared in this form, so it cannot change.
export const addressByIndex = {
  write: (photos, index) => String(index),
  read: (photos, address) => (address === null ? null : parseInt(address, 10)),
};

// For a list that can change while it is open: the same photo stays open.
export const addressByUrl = {
  write: (photos, index) => photos[index].url,
  read: (photos, address) => {
    const index = photos.findIndex(({ url }) => url === address);
    return index === -1 ? null : index;
  },
};

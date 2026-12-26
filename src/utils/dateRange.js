// EXIF times carry no zone and were read as Mountain Time when the photos were
// added. Formatting in the same zone gives back the camera's own dates, whatever
// zone the visitor is in.
const formatter = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Denver',
});

// A single date when both fall on the same day. `last` is absent from album
// lists published before it was added.
export const formatDateRange = (first, last) => {
  if (!first) return null;
  return formatter.formatRange(new Date(first), new Date(last ?? first));
};

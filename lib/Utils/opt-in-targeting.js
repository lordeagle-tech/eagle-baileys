export const filterOptInRecipients = (contacts, requiredTags = []) => {
  if (!Array.isArray(contacts)) {
    throw new TypeError('contacts must be an array');
  }
  if (!Array.isArray(requiredTags) || requiredTags.some(tag => typeof tag !== 'string')) {
    throw new TypeError('requiredTags must be an array of strings');
  }

  return contacts.filter(contact =>
    contact?.optedIn === true &&
    typeof contact.jid === 'string' &&
    contact.jid.length > 0 &&
    requiredTags.every(tag => Array.isArray(contact.tags) && contact.tags.includes(tag))
  );
};

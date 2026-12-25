import dotenv from 'dotenv';

// Imported by each program that works on the live site, and by nothing they
// share: the admin's demo uses the same modules, and must not have the settings.
dotenv.config();

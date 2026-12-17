import { invalidateCacheScopes } from "../utils/cache.js";

const idOf = (value) => (value ? String(value._id || value) : null);

export const invalidateCompanyListing = () =>
  invalidateCacheScopes("companies:list");

export const invalidateCompany = (companyId) =>
  invalidateCacheScopes("companies:list", `company:${idOf(companyId)}`);

export const invalidateCompanyDrives = (companyId) => {
  const id = idOf(companyId);
  if (!id) return Promise.resolve();
  return invalidateCacheScopes(
    `company:drives:${id}`,
    `applications:company:${id}`,
    "drives:active:list"
  );
};

export const invalidateDriveData = (drive) => {
  const driveId = idOf(drive);
  const companyId = idOf(drive?.company);
  return invalidateCacheScopes(
    driveId && `eligibility:drive:${driveId}`,
    driveId && `drive:${driveId}`,
    "drives:active:list",
    companyId && `company:drives:${companyId}`,
    companyId && `applications:company:${companyId}`
  );
};

export const invalidateStudentEligibility = (studentId) => {
  const id = idOf(studentId);
  if (!id) return Promise.resolve();
  return invalidateCacheScopes(`eligibility:student:${id}`);
};

export const invalidateStudentsEligibility = async (studentIds) => {
  const ids = [...new Set(studentIds.map(idOf).filter(Boolean))];
  for (let offset = 0; offset < ids.length; offset += 100) {
    await invalidateCacheScopes(...ids.slice(offset, offset + 100).map((id) => `eligibility:student:${id}`));
  }
};

export const invalidateApplicationData = (application, { applicantCountChanged = false } = {}) => {
  const applicationId = idOf(application);
  const studentId = idOf(application?.student);
  const companyId = idOf(application?.company);
  const driveId = idOf(application?.driveId);
  return invalidateCacheScopes(
    applicationId && `application:${applicationId}`,
    studentId && `applications:student:${studentId}`,
    companyId && `company:drives:${companyId}`,
    companyId && `applications:company:${companyId}`,
    applicantCountChanged && driveId && `drive:${driveId}`,
    applicantCountChanged && "drives:active:list"
  );
};

export const invalidateApplicationsData = async (applications) => {
  const scopes = applications.flatMap((application) => {
      const applicationId = idOf(application);
      const studentId = idOf(application.student);
      const companyId = idOf(application.company);
      return [
        applicationId && `application:${applicationId}`,
        studentId && `applications:student:${studentId}`,
        companyId && `company:drives:${companyId}`,
        companyId && `applications:company:${companyId}`,
      ].filter(Boolean);
  });
  const uniqueScopes = [...new Set(scopes)];
  for (let offset = 0; offset < uniqueScopes.length; offset += 100) {
    await invalidateCacheScopes(...uniqueScopes.slice(offset, offset + 100));
  }
};
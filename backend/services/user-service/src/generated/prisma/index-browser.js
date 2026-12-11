
Object.defineProperty(exports, "__esModule", { value: true });

const {
  Decimal,
  objectEnumValues,
  makeStrictEnum,
  Public,
  getRuntime,
  skip
} = require('./runtime/index-browser.js')


const Prisma = {}

exports.Prisma = Prisma
exports.$Enums = {}

/**
 * Prisma Client JS version: 5.22.0
 * Query Engine version: 605197351a3c8bdd595af2d2a9bc3025bca48ea2
 */
Prisma.prismaVersion = {
  client: "5.22.0",
  engine: "605197351a3c8bdd595af2d2a9bc3025bca48ea2"
}

Prisma.PrismaClientKnownRequestError = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`PrismaClientKnownRequestError is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)};
Prisma.PrismaClientUnknownRequestError = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`PrismaClientUnknownRequestError is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.PrismaClientRustPanicError = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`PrismaClientRustPanicError is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.PrismaClientInitializationError = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`PrismaClientInitializationError is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.PrismaClientValidationError = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`PrismaClientValidationError is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.NotFoundError = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`NotFoundError is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.Decimal = Decimal

/**
 * Re-export of sql-template-tag
 */
Prisma.sql = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`sqltag is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.empty = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`empty is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.join = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`join is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.raw = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`raw is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.validator = Public.validator

/**
* Extensions
*/
Prisma.getExtensionContext = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`Extensions.getExtensionContext is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}
Prisma.defineExtension = () => {
  const runtimeName = getRuntime().prettyName;
  throw new Error(`Extensions.defineExtension is unable to run in this browser environment, or has been bundled for the browser (running in ${runtimeName}).
In case this error is unexpected for you, please report it in https://pris.ly/prisma-prisma-bug-report`,
)}

/**
 * Shorthand utilities for JSON filtering
 */
Prisma.DbNull = objectEnumValues.instances.DbNull
Prisma.JsonNull = objectEnumValues.instances.JsonNull
Prisma.AnyNull = objectEnumValues.instances.AnyNull

Prisma.NullTypes = {
  DbNull: objectEnumValues.classes.DbNull,
  JsonNull: objectEnumValues.classes.JsonNull,
  AnyNull: objectEnumValues.classes.AnyNull
}



/**
 * Enums
 */

exports.Prisma.TransactionIsolationLevel = makeStrictEnum({
  ReadUncommitted: 'ReadUncommitted',
  ReadCommitted: 'ReadCommitted',
  RepeatableRead: 'RepeatableRead',
  Serializable: 'Serializable'
});

exports.Prisma.UserProfileScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  firstName: 'firstName',
  lastName: 'lastName',
  email: 'email',
  isPT: 'isPT',
  ptSuspended: 'ptSuspended',
  listingVersion: 'listingVersion',
  listingPublishedAt: 'listingPublishedAt',
  ptLockSeq: 'ptLockSeq',
  referralCode: 'referralCode',
  dateOfBirth: 'dateOfBirth',
  age: 'age',
  gender: 'gender',
  heightCm: 'heightCm',
  goal: 'goal',
  activityLevel: 'activityLevel',
  experienceLevel: 'experienceLevel',
  competesInSport: 'competesInSport',
  safetyScreeningStatus: 'safetyScreeningStatus',
  safetyScreeningFlags: 'safetyScreeningFlags',
  preferredTrainingDays: 'preferredTrainingDays',
  availableEquipment: 'availableEquipment',
  injuries: 'injuries',
  preferredSplit: 'preferredSplit',
  hasCompletedOnboarding: 'hasCompletedOnboarding',
  currentWeight: 'currentWeight',
  targetWeight: 'targetWeight',
  startingWeight: 'startingWeight',
  startingWeightSource: 'startingWeightSource',
  dietaryPreference: 'dietaryPreference',
  photoUrl: 'photoUrl',
  nutritionBudgetLevel: 'nutritionBudgetLevel',
  region: 'region',
  unitSystem: 'unitSystem',
  energyUnit: 'energyUnit',
  sessionDurationMinutes: 'sessionDurationMinutes',
  isAcceptingClients: 'isAcceptingClients',
  notAcceptingReason: 'notAcceptingReason',
  firstNameNormalized: 'firstNameNormalized',
  lastNameNormalized: 'lastNameNormalized',
  searchCity: 'searchCity',
  searchDistrict: 'searchDistrict',
  searchWard: 'searchWard',
  searchProvinceCode: 'searchProvinceCode',
  searchWardCode: 'searchWardCode',
  gymId: 'gymId',
  specialties: 'specialties',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  dataOrigin: 'dataOrigin',
  goalIntent: 'goalIntent',
  ptBudgetVnd: 'ptBudgetVnd'
};

exports.Prisma.PTApplicationScalarFieldEnum = {
  id: 'id',
  userProfileId: 'userProfileId',
  status: 'status',
  phoneNumber: 'phoneNumber',
  nationalIdNumber: 'nationalIdNumber',
  currentAddress: 'currentAddress',
  idCardFrontUrl: 'idCardFrontUrl',
  idCardBackUrl: 'idCardBackUrl',
  portraitPhotoUrl: 'portraitPhotoUrl',
  yearsOfExperience: 'yearsOfExperience',
  educationBackground: 'educationBackground',
  previousWorkExperience: 'previousWorkExperience',
  professionalBio: 'professionalBio',
  mainSpecialties: 'mainSpecialties',
  targetClientGroups: 'targetClientGroups',
  primaryTrainingGoals: 'primaryTrainingGoals',
  trainingMethodsApproach: 'trainingMethodsApproach',
  portfolioUrl: 'portfolioUrl',
  linkedinUrl: 'linkedinUrl',
  websiteUrl: 'websiteUrl',
  socialLinks: 'socialLinks',
  availabilityNotes: 'availabilityNotes',
  availableTimeSlots: 'availableTimeSlots',
  serviceMode: 'serviceMode',
  operatingAreas: 'operatingAreas',
  desiredSessionPrice: 'desiredSessionPrice',
  availableDays: 'availableDays',
  availableFrom: 'availableFrom',
  availableUntil: 'availableUntil',
  gymAffiliation: 'gymAffiliation',
  monthlyProgramPrice: 'monthlyProgramPrice',
  packagePrice: 'packagePrice',
  sessionsPerPackage: 'sessionsPerPackage',
  sessionDurationMinutes: 'sessionDurationMinutes',
  availabilityBlocks: 'availabilityBlocks',
  additionalPricingNotes: 'additionalPricingNotes',
  onlinePricePerSession: 'onlinePricePerSession',
  offlinePricePerSession: 'offlinePricePerSession',
  onlinePackagePrice: 'onlinePackagePrice',
  offlinePackagePrice: 'offlinePackagePrice',
  otherReferences: 'otherReferences',
  residenceProvinceCode: 'residenceProvinceCode',
  residenceWardCode: 'residenceWardCode',
  residenceAddressLine: 'residenceAddressLine',
  residenceLegacyDistrictName: 'residenceLegacyDistrictName',
  applicationTrainingLocations: 'applicationTrainingLocations',
  adminNote: 'adminNote',
  rejectionReason: 'rejectionReason',
  reviewedByUserId: 'reviewedByUserId',
  submittedAt: 'submittedAt',
  reviewedAt: 'reviewedAt',
  approvedAt: 'approvedAt',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  languages: 'languages'
};

exports.Prisma.PTApplicationCertificateScalarFieldEnum = {
  id: 'id',
  applicationId: 'applicationId',
  verificationStatus: 'verificationStatus',
  certificationNumber: 'certificationNumber',
  certificateName: 'certificateName',
  issuingOrganization: 'issuingOrganization',
  isCurrentlyValid: 'isCurrentlyValid',
  certificationStatus: 'certificationStatus',
  issueDate: 'issueDate',
  expirationDate: 'expirationDate',
  certificateFileUrl: 'certificateFileUrl',
  createdAt: 'createdAt'
};

exports.Prisma.PTApplicationMediaScalarFieldEnum = {
  id: 'id',
  applicationId: 'applicationId',
  groupType: 'groupType',
  fileUrl: 'fileUrl',
  label: 'label',
  createdAt: 'createdAt'
};

exports.Prisma.ContractScalarFieldEnum = {
  agentActionId: 'agentActionId',
  dataOrigin: 'dataOrigin',
  id: 'id',
  ptUserId: 'ptUserId',
  clientUserId: 'clientUserId',
  status: 'status',
  packageType: 'packageType',
  packageName: 'packageName',
  sessionMode: 'sessionMode',
  description: 'description',
  packageQuantity: 'packageQuantity',
  extraSessions: 'extraSessions',
  totalSessions: 'totalSessions',
  usedSessions: 'usedSessions',
  compensatedSessions: 'compensatedSessions',
  price: 'price',
  pricePerSession: 'pricePerSession',
  startDate: 'startDate',
  endDate: 'endDate',
  completedAt: 'completedAt',
  validityDays: 'validityDays',
  clientMessage: 'clientMessage',
  rejectionReason: 'rejectionReason',
  cancelledBy: 'cancelledBy',
  cancellationReason: 'cancellationReason',
  terms: 'terms',
  notes: 'notes',
  eSignProvider: 'eSignProvider',
  eSignRequestId: 'eSignRequestId',
  eSignStatus: 'eSignStatus',
  eSignTestMode: 'eSignTestMode',
  eSignSentAt: 'eSignSentAt',
  clientSignedAt: 'clientSignedAt',
  ptSignedAt: 'ptSignedAt',
  fullySignedAt: 'fullySignedAt',
  contractPdfPath: 'contractPdfPath',
  signedPdfUrl: 'signedPdfUrl',
  eSignError: 'eSignError',
  clientSignerEmail: 'clientSignerEmail',
  ptSignerEmail: 'ptSignerEmail',
  gymId: 'gymId',
  source: 'source',
  paymentTransactionId: 'paymentTransactionId',
  paymentDueAt: 'paymentDueAt',
  paymentDeadlineExtendedAt: 'paymentDeadlineExtendedAt',
  ptHoldbackRate: 'ptHoldbackRate',
  ptHoldbackPolicyVersion: 'ptHoldbackPolicyVersion',
  holdbackReleasedAt: 'holdbackReleasedAt',
  platformRate: 'platformRate',
  ptRate: 'ptRate',
  gymRate: 'gymRate',
  gymBrandId: 'gymBrandId',
  gymAgreementId: 'gymAgreementId',
  gymAgreementScope: 'gymAgreementScope',
  gymMembershipId: 'gymMembershipId',
  terminationReason: 'terminationReason',
  terminatedAt: 'terminatedAt',
  clientExitAcceptedAt: 'clientExitAcceptedAt',
  clientExitRestrictionId: 'clientExitRestrictionId',
  releasedToPt: 'releasedToPt',
  releasedToGym: 'releasedToGym',
  releasedToPlatform: 'releasedToPlatform',
  packageId: 'packageId',
  packageSourceName: 'packageSourceName',
  sessionDurationMinutes: 'sessionDurationMinutes',
  lowAvailabilityWarned: 'lowAvailabilityWarned',
  slotsAtPurchase: 'slotsAtPurchase',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.SessionScalarFieldEnum = {
  id: 'id',
  contractId: 'contractId',
  clientUserId: 'clientUserId',
  ptUserId: 'ptUserId',
  status: 'status',
  sessionMode: 'sessionMode',
  scheduledStartAt: 'scheduledStartAt',
  scheduledEndAt: 'scheduledEndAt',
  location: 'location',
  notes: 'notes',
  ptNotes: 'ptNotes',
  cancelledBy: 'cancelledBy',
  cancellationReason: 'cancellationReason',
  sessionDeducted: 'sessionDeducted',
  completedAt: 'completedAt',
  ptAtFault: 'ptAtFault',
  roomPtJoinedAt: 'roomPtJoinedAt',
  roomClientJoinedAt: 'roomClientJoinedAt',
  clientConfirmDeadline: 'clientConfirmDeadline',
  autoConfirmed: 'autoConfirmed',
  disputeReason: 'disputeReason',
  disputedAt: 'disputedAt',
  disputeType: 'disputeType',
  resolvedBy: 'resolvedBy',
  resolutionNote: 'resolutionNote',
  resolvedAt: 'resolvedAt',
  resolvedByCaseDecisionId: 'resolvedByCaseDecisionId',
  noShowQuotaBookedAt: 'noShowQuotaBookedAt',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.SessionReviewScalarFieldEnum = {
  id: 'id',
  sessionId: 'sessionId',
  contractId: 'contractId',
  clientUserId: 'clientUserId',
  rating: 'rating',
  comment: 'comment',
  createdAt: 'createdAt'
};

exports.Prisma.ClientReviewScalarFieldEnum = {
  id: 'id',
  sessionId: 'sessionId',
  contractId: 'contractId',
  ptUserId: 'ptUserId',
  rating: 'rating',
  comment: 'comment',
  createdAt: 'createdAt'
};

exports.Prisma.NotificationScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  text: 'text',
  eventType: 'eventType',
  entityType: 'entityType',
  entityId: 'entityId',
  link: 'link',
  dedupeKey: 'dedupeKey',
  unread: 'unread',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.NotificationPreferenceScalarFieldEnum = {
  userId: 'userId',
  workoutUpcomingEnabled: 'workoutUpcomingEnabled',
  workoutRescheduledEnabled: 'workoutRescheduledEnabled',
  workoutUnfinishedEnabled: 'workoutUnfinishedEnabled',
  planUpdatedEnabled: 'planUpdatedEnabled',
  ptFeedbackEnabled: 'ptFeedbackEnabled',
  updatedAt: 'updatedAt'
};

exports.Prisma.PushDeviceScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  token: 'token',
  platform: 'platform',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.PTAvailabilityScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  dayOfWeek: 'dayOfWeek',
  startTime: 'startTime',
  endTime: 'endTime',
  isActive: 'isActive',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.PTScheduleExceptionScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  date: 'date',
  reason: 'reason',
  createdAt: 'createdAt'
};

exports.Prisma.VietnamProvinceScalarFieldEnum = {
  code: 'code',
  name: 'name',
  nameNormalized: 'nameNormalized',
  codename: 'codename',
  divisionType: 'divisionType',
  phoneCode: 'phoneCode',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.VietnamWardScalarFieldEnum = {
  code: 'code',
  provinceCode: 'provinceCode',
  name: 'name',
  nameNormalized: 'nameNormalized',
  codename: 'codename',
  divisionType: 'divisionType',
  shortCodename: 'shortCodename',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.VietnamWardGeoScalarFieldEnum = {
  wardCode: 'wardCode',
  provinceCode: 'provinceCode',
  centroidLat: 'centroidLat',
  centroidLng: 'centroidLng',
  minLat: 'minLat',
  maxLat: 'maxLat',
  minLng: 'minLng',
  maxLng: 'maxLng',
  source: 'source',
  createdAt: 'createdAt'
};

exports.Prisma.PTTrainingLocationScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  provinceCode: 'provinceCode',
  wardCode: 'wardCode',
  gymName: 'gymName',
  gymNameNormalized: 'gymNameNormalized',
  addressLine: 'addressLine',
  legacyDistrictName: 'legacyDistrictName',
  gymId: 'gymId',
  latitude: 'latitude',
  longitude: 'longitude',
  isPrimary: 'isPrimary',
  isActive: 'isActive',
  note: 'note',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.PTServicePackageScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  name: 'name',
  description: 'description',
  sessionCount: 'sessionCount',
  price: 'price',
  sessionMode: 'sessionMode',
  sessionDurationMinutes: 'sessionDurationMinutes',
  validityDays: 'validityDays',
  isActive: 'isActive',
  archivedAt: 'archivedAt',
  version: 'version',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.SessionRescheduleRequestScalarFieldEnum = {
  id: 'id',
  sessionId: 'sessionId',
  requestedBy: 'requestedBy',
  originalStartAt: 'originalStartAt',
  originalEndAt: 'originalEndAt',
  proposedStartAt: 'proposedStartAt',
  proposedEndAt: 'proposedEndAt',
  reason: 'reason',
  status: 'status',
  respondedAt: 'respondedAt',
  responseNote: 'responseNote',
  createdAt: 'createdAt'
};

exports.Prisma.InBodyEntryScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  date: 'date',
  dateOnly: 'dateOnly',
  weight: 'weight',
  height: 'height',
  bmi: 'bmi',
  bodyFat: 'bodyFat',
  bodyFatPct: 'bodyFatPct',
  muscleMass: 'muscleMass',
  visceralFat: 'visceralFat',
  bmr: 'bmr',
  rightArmMuscle: 'rightArmMuscle',
  leftArmMuscle: 'leftArmMuscle',
  trunkMuscle: 'trunkMuscle',
  rightLegMuscle: 'rightLegMuscle',
  leftLegMuscle: 'leftLegMuscle',
  rightArmFat: 'rightArmFat',
  leftArmFat: 'leftArmFat',
  trunkFat: 'trunkFat',
  rightLegFat: 'rightLegFat',
  leftLegFat: 'leftLegFat',
  status: 'status',
  notes: 'notes',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.AuditLogScalarFieldEnum = {
  id: 'id',
  actorUserId: 'actorUserId',
  action: 'action',
  entityType: 'entityType',
  entityId: 'entityId',
  metadata: 'metadata',
  ipAddress: 'ipAddress',
  userAgent: 'userAgent',
  createdAt: 'createdAt',
  legalHoldUntil: 'legalHoldUntil'
};

exports.Prisma.SessionSettlementScalarFieldEnum = {
  id: 'id',
  kind: 'kind',
  idempotencyKey: 'idempotencyKey',
  sessionId: 'sessionId',
  contractId: 'contractId',
  reason: 'reason',
  status: 'status',
  attempts: 'attempts',
  lastError: 'lastError',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  settledAt: 'settledAt',
  requestSnapshot: 'requestSnapshot',
  result: 'result',
  appliedAt: 'appliedAt',
  conflictNote: 'conflictNote',
  nextAttemptAt: 'nextAttemptAt'
};

exports.Prisma.ClientJourneyScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  ptId: 'ptId',
  contractId: 'contractId',
  programId: 'programId',
  trainingCycleId: 'trainingCycleId',
  nutritionGoalId: 'nutritionGoalId',
  goal: 'goal',
  experience: 'experience',
  ageBand: 'ageBand',
  baselineWeight: 'baselineWeight',
  baselineBodyFat: 'baselineBodyFat',
  baselineLeanMass: 'baselineLeanMass',
  trainingDays: 'trainingDays',
  sessionMinutes: 'sessionMinutes',
  constraints: 'constraints',
  durationWeeks: 'durationWeeks',
  sessionsPrescribed: 'sessionsPrescribed',
  sessionsCompleted: 'sessionsCompleted',
  nutritionAdherence: 'nutritionAdherence',
  endingWeight: 'endingWeight',
  endingBodyFat: 'endingBodyFat',
  endingLeanMass: 'endingLeanMass',
  strengthChangePercent: 'strengthChangePercent',
  goalAchievement: 'goalAchievement',
  verificationStatus: 'verificationStatus',
  dataOrigin: 'dataOrigin',
  status: 'status',
  startedAt: 'startedAt',
  endedAt: 'endedAt',
  baselineSnapshot: 'baselineSnapshot'
};

exports.Prisma.AgentContractDraftScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  ptId: 'ptId',
  packageId: 'packageId',
  snapshot: 'snapshot',
  status: 'status',
  contractId: 'contractId',
  expiresAt: 'expiresAt',
  createdAt: 'createdAt'
};

exports.Prisma.UserPreferenceScalarFieldEnum = {
  userId: 'userId',
  showRpeRir: 'showRpeRir',
  defaultRestSeconds: 'defaultRestSeconds',
  keepScreenAwake: 'keepScreenAwake',
  restTimerSound: 'restTimerSound',
  restTimerVibration: 'restTimerVibration',
  smartPrefill: 'smartPrefill',
  showMacros: 'showMacros',
  updatedAt: 'updatedAt'
};

exports.Prisma.PtRestrictionScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  type: 'type',
  reasonCategory: 'reasonCategory',
  reasonText: 'reasonText',
  publicReason: 'publicReason',
  imposedBy: 'imposedBy',
  lockSeq: 'lockSeq',
  startedAt: 'startedAt',
  endedAt: 'endedAt',
  endKind: 'endKind',
  liftedBy: 'liftedBy',
  liftReason: 'liftReason',
  lastJustifiedAt: 'lastJustifiedAt',
  lastJustifiedBy: 'lastJustifiedBy',
  lastJustification: 'lastJustification',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  scope: 'scope',
  contractId: 'contractId',
  supersedesRestrictionId: 'supersedesRestrictionId'
};

exports.Prisma.PtRestrictionContractExtensionScalarFieldEnum = {
  id: 'id',
  restrictionId: 'restrictionId',
  contractId: 'contractId',
  blockedMs: 'blockedMs',
  previousEndDate: 'previousEndDate',
  newEndDate: 'newEndDate',
  appliedAt: 'appliedAt'
};

exports.Prisma.PtListingRevisionScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  status: 'status',
  source: 'source',
  parentRevisionId: 'parentRevisionId',
  baseVersion: 'baseVersion',
  draftVersion: 'draftVersion',
  payload: 'payload',
  previousSnapshot: 'previousSnapshot',
  systemAdjustments: 'systemAdjustments',
  submittedBy: 'submittedBy',
  submittedAt: 'submittedAt',
  reviewedBy: 'reviewedBy',
  reviewedAt: 'reviewedAt',
  reviewNote: 'reviewNote',
  ownerNote: 'ownerNote',
  adminReason: 'adminReason',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.PtPhysiquePhotoScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  storageKey: 'storageKey',
  status: 'status',
  sortOrder: 'sortOrder',
  isCover: 'isCover',
  mime: 'mime',
  bytes: 'bytes',
  contentHash: 'contentHash',
  uploadedBy: 'uploadedBy',
  retiredAt: 'retiredAt',
  createdAt: 'createdAt'
};

exports.Prisma.PtMediaUploadIntentScalarFieldEnum = {
  id: 'id',
  ptUserId: 'ptUserId',
  objectKey: 'objectKey',
  status: 'status',
  expiresAt: 'expiresAt',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.ClientCompatEventScalarFieldEnum = {
  id: 'id',
  route: 'route',
  actorUserId: 'actorUserId',
  clientHeader: 'clientHeader',
  outcome: 'outcome',
  createdAt: 'createdAt'
};

exports.Prisma.PtTermsAcceptanceScalarFieldEnum = {
  id: 'id',
  userId: 'userId',
  version: 'version',
  source: 'source',
  acceptedAt: 'acceptedAt',
  ipAddress: 'ipAddress',
  userAgent: 'userAgent',
  legalHoldUntil: 'legalHoldUntil'
};

exports.Prisma.DisputeCaseScalarFieldEnum = {
  id: 'id',
  sessionId: 'sessionId',
  contractId: 'contractId',
  clientUserId: 'clientUserId',
  ptUserId: 'ptUserId',
  type: 'type',
  status: 'status',
  escalated: 'escalated',
  investigatorId: 'investigatorId',
  execStatus: 'execStatus',
  execDecisionId: 'execDecisionId',
  closeReason: 'closeReason',
  previousCaseId: 'previousCaseId',
  execLeaseOwner: 'execLeaseOwner',
  execLeaseUntil: 'execLeaseUntil',
  version: 'version',
  createdBy: 'createdBy',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.DisputePolicyReviewEventScalarFieldEnum = {
  id: 'id',
  reviewId: 'reviewId',
  contractId: 'contractId',
  actorUserId: 'actorUserId',
  actorRole: 'actorRole',
  action: 'action',
  note: 'note',
  idempotencyKey: 'idempotencyKey',
  payload: 'payload',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCasePolicyEligibilityReviewScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  contractId: 'contractId',
  result: 'result',
  evidenceIds: 'evidenceIds',
  evidenceRefs: 'evidenceRefs',
  reasoning: 'reasoning',
  proposedBy: 'proposedBy',
  approvedBy: 'approvedBy',
  approvedAt: 'approvedAt',
  supersedesId: 'supersedesId',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseIssueScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  kind: 'kind',
  finding: 'finding',
  note: 'note',
  recordedBy: 'recordedBy',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseClaimScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  claimantRole: 'claimantRole',
  text: 'text',
  moves: 'moves',
  createdBy: 'createdBy',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseEvidenceScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  provenanceType: 'provenanceType',
  source: 'source',
  subject: 'subject',
  scopeSessionId: 'scopeSessionId',
  scopeContractId: 'scopeContractId',
  eventAt: 'eventAt',
  capturedAt: 'capturedAt',
  submittedBy: 'submittedBy',
  submittedRole: 'submittedRole',
  captureStatus: 'captureStatus',
  snapshotVersion: 'snapshotVersion',
  contentHash: 'contentHash',
  payload: 'payload',
  sensitivity: 'sensitivity',
  verificationStatus: 'verificationStatus',
  supersedesId: 'supersedesId',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseStatementScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  partyRole: 'partyRole',
  authorUserId: 'authorUserId',
  version: 'version',
  source: 'source',
  text: 'text',
  supplementReason: 'supplementReason',
  supersedesId: 'supersedesId',
  contentHash: 'contentHash',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseShareScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  evidenceId: 'evidenceId',
  statementId: 'statementId',
  sharedWithRole: 'sharedWithRole',
  sharedBy: 'sharedBy',
  reason: 'reason',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseAssessmentScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  claimId: 'claimId',
  assessorId: 'assessorId',
  directEvidenceIds: 'directEvidenceIds',
  indirectEvidenceIds: 'indirectEvidenceIds',
  rebuttalEvidenceIds: 'rebuttalEvidenceIds',
  relevanceNote: 'relevanceNote',
  verifiabilityNote: 'verifiabilityNote',
  consistencyNote: 'consistencyNote',
  result: 'result',
  reasoning: 'reasoning',
  evidenceSnapshot: 'evidenceSnapshot',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseFindingScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  finding: 'finding',
  reasoning: 'reasoning',
  recordedBy: 'recordedBy',
  supersedesId: 'supersedesId',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseProposalScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  findingId: 'findingId',
  outcome: 'outcome',
  proposerId: 'proposerId',
  executionBlockedReason: 'executionBlockedReason',
  evidenceSnapshot: 'evidenceSnapshot',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseApprovalScalarFieldEnum = {
  id: 'id',
  proposalId: 'proposalId',
  approverId: 'approverId',
  result: 'result',
  reason: 'reason',
  conflictOfInterestDeclaredNone: 'conflictOfInterestDeclaredNone',
  evidenceChangeAcknowledged: 'evidenceChangeAcknowledged',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseEventScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  actorUserId: 'actorUserId',
  actorRole: 'actorRole',
  action: 'action',
  fromStatus: 'fromStatus',
  toStatus: 'toStatus',
  note: 'note',
  idempotencyKey: 'idempotencyKey',
  payload: 'payload',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseAccessLogScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  viewerUserId: 'viewerUserId',
  viewerRole: 'viewerRole',
  evidenceId: 'evidenceId',
  action: 'action',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseExecutionScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  decisionId: 'decisionId',
  sessionId: 'sessionId',
  outcome: 'outcome',
  actorUserId: 'actorUserId',
  idempotencyKey: 'idempotencyKey',
  attempt: 'attempt',
  state: 'state',
  blockedReason: 'blockedReason',
  response: 'response',
  note: 'note',
  createdAt: 'createdAt'
};

exports.Prisma.LateOpenReconciliationScalarFieldEnum = {
  id: 'id',
  sessionId: 'sessionId',
  contractId: 'contractId',
  settlementRowId: 'settlementRowId',
  stepKind: 'stepKind',
  lateKey: 'lateKey',
  assignee: 'assignee',
  reason: 'reason',
  verificationNote: 'verificationNote',
  evidenceRefs: 'evidenceRefs',
  policyBasis: 'policyBasis',
  proposedBy: 'proposedBy',
  approvedBy: 'approvedBy',
  approvedAt: 'approvedAt',
  outcome: 'outcome',
  outcomeAt: 'outcomeAt',
  createdAt: 'createdAt'
};

exports.Prisma.LateOpenReconciliationEventScalarFieldEnum = {
  id: 'id',
  settlementRowId: 'settlementRowId',
  reconciliationId: 'reconciliationId',
  sessionId: 'sessionId',
  contractId: 'contractId',
  action: 'action',
  actorUserId: 'actorUserId',
  actorRole: 'actorRole',
  note: 'note',
  payload: 'payload',
  idempotencyKey: 'idempotencyKey',
  createdAt: 'createdAt'
};

exports.Prisma.LateOpenRecoveryScalarFieldEnum = {
  id: 'id',
  reconciliationId: 'reconciliationId',
  settlementRowId: 'settlementRowId',
  openedBy: 'openedBy',
  reason: 'reason',
  classification: 'classification',
  haltCode: 'haltCode',
  observation: 'observation',
  approvedBy: 'approvedBy',
  approvedAt: 'approvedAt',
  outcome: 'outcome',
  outcomeAt: 'outcomeAt',
  createdAt: 'createdAt'
};

exports.Prisma.D65bResolutionScalarFieldEnum = {
  id: 'id',
  sessionId: 'sessionId',
  contractId: 'contractId',
  settlementRowId: 'settlementRowId',
  clientUserId: 'clientUserId',
  ptUserId: 'ptUserId',
  reason: 'reason',
  evidenceRefs: 'evidenceRefs',
  proposedBy: 'proposedBy',
  ledgerBefore: 'ledgerBefore',
  createdAt: 'createdAt',
  approvedBy: 'approvedBy',
  approvedAt: 'approvedAt',
  approvalReason: 'approvalReason',
  outcome: 'outcome',
  outcomeAt: 'outcomeAt',
  ledgerAfter: 'ledgerAfter',
  rejectedBy: 'rejectedBy',
  rejectedAt: 'rejectedAt',
  rejectionReason: 'rejectionReason'
};

exports.Prisma.D65bResolutionEventScalarFieldEnum = {
  id: 'id',
  resolutionId: 'resolutionId',
  settlementRowId: 'settlementRowId',
  sessionId: 'sessionId',
  contractId: 'contractId',
  action: 'action',
  actorUserId: 'actorUserId',
  actorRole: 'actorRole',
  note: 'note',
  payload: 'payload',
  idempotencyKey: 'idempotencyKey',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCasePartyNoticeScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  sessionId: 'sessionId',
  userId: 'userId',
  partyRole: 'partyRole',
  kind: 'kind',
  notificationId: 'notificationId',
  recordedAt: 'recordedAt',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseDeadlineScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  sessionId: 'sessionId',
  userId: 'userId',
  partyRole: 'partyRole',
  kind: 'kind',
  hours: 'hours',
  startedAt: 'startedAt',
  pausedAt: 'pausedAt',
  pausedSeconds: 'pausedSeconds',
  status: 'status',
  satisfiedAt: 'satisfiedAt',
  expiredAt: 'expiredAt',
  noticeId: 'noticeId',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt'
};

exports.Prisma.DisputeCaseAgreementScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  outcome: 'outcome',
  contentHash: 'contentHash',
  note: 'note',
  proposedBy: 'proposedBy',
  status: 'status',
  agreedAt: 'agreedAt',
  findingId: 'findingId',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseAgreementConfirmationScalarFieldEnum = {
  id: 'id',
  agreementId: 'agreementId',
  partyRole: 'partyRole',
  userId: 'userId',
  confirmedHash: 'confirmedHash',
  confirmedAt: 'confirmedAt'
};

exports.Prisma.DisputeCaseAppealScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  partyRole: 'partyRole',
  requestedBy: 'requestedBy',
  reason: 'reason',
  noticeRecordedAt: 'noticeRecordedAt',
  status: 'status',
  reviewerId: 'reviewerId',
  reviewerAssignedBy: 'reviewerAssignedBy',
  result: 'result',
  reasoning: 'reasoning',
  previousFindingId: 'previousFindingId',
  newFindingId: 'newFindingId',
  decidedAt: 'decidedAt',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeCaseAppealConsequenceScalarFieldEnum = {
  id: 'id',
  appealId: 'appealId',
  caseId: 'caseId',
  kind: 'kind',
  status: 'status',
  detail: 'detail',
  note: 'note',
  createdAt: 'createdAt',
  resolvedAt: 'resolvedAt',
  resolvedBy: 'resolvedBy'
};

exports.Prisma.DisputeCaseQuotaCorrectionScalarFieldEnum = {
  id: 'id',
  consequenceId: 'consequenceId',
  caseId: 'caseId',
  contractId: 'contractId',
  delta: 'delta',
  reason: 'reason',
  proposedBy: 'proposedBy',
  approvedBy: 'approvedBy',
  approvedAt: 'approvedAt',
  appliedAt: 'appliedAt',
  usedBefore: 'usedBefore',
  usedAfter: 'usedAfter',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeHeldMoneyReviewScalarFieldEnum = {
  id: 'id',
  settlementRowId: 'settlementRowId',
  sessionId: 'sessionId',
  contractId: 'contractId',
  firstSeenAt: 'firstSeenAt',
  nextReviewDueAt: 'nextReviewDueAt',
  ownerEscalatedAt: 'ownerEscalatedAt',
  closedAt: 'closedAt',
  createdAt: 'createdAt'
};

exports.Prisma.DisputeHeldMoneyDecisionScalarFieldEnum = {
  id: 'id',
  reviewId: 'reviewId',
  decision: 'decision',
  reason: 'reason',
  exitRef: 'exitRef',
  decidedBy: 'decidedBy',
  decidedAt: 'decidedAt'
};

exports.Prisma.DisputeCaseDecisionReplacementScalarFieldEnum = {
  id: 'id',
  caseId: 'caseId',
  oldApprovalId: 'oldApprovalId',
  sessionId: 'sessionId',
  contractId: 'contractId',
  clientUserId: 'clientUserId',
  ptUserId: 'ptUserId',
  proposedBy: 'proposedBy',
  reason: 'reason',
  checksAtProposal: 'checksAtProposal',
  createdAt: 'createdAt',
  approvedBy: 'approvedBy',
  approvedAt: 'approvedAt',
  approvalReason: 'approvalReason',
  checksAtApproval: 'checksAtApproval',
  rejectedBy: 'rejectedBy',
  rejectedAt: 'rejectedAt',
  rejectionReason: 'rejectionReason'
};

exports.Prisma.PtDiscoveryEpochScalarFieldEnum = {
  epoch: 'epoch',
  status: 'status',
  isCurrent: 'isCurrent',
  createdAt: 'createdAt',
  readyAt: 'readyAt'
};

exports.Prisma.PtDiscoveryStatScalarFieldEnum = {
  epoch: 'epoch',
  ptUserId: 'ptUserId',
  ratingAvg: 'ratingAvg',
  ratingCount: 'ratingCount',
  bayesRating: 'bayesRating',
  completeness: 'completeness',
  availableHours7d: 'availableHours7d',
  accepting: 'accepting',
  approvedAt: 'approvedAt',
  fromPriceOverall: 'fromPriceOverall',
  fromPriceOnline: 'fromPriceOnline',
  fromPriceOffline: 'fromPriceOffline',
  quality: 'quality'
};

exports.Prisma.SortOrder = {
  asc: 'asc',
  desc: 'desc'
};

exports.Prisma.NullableJsonNullValueInput = {
  DbNull: Prisma.DbNull,
  JsonNull: Prisma.JsonNull
};

exports.Prisma.JsonNullValueInput = {
  JsonNull: Prisma.JsonNull
};

exports.Prisma.QueryMode = {
  default: 'default',
  insensitive: 'insensitive'
};

exports.Prisma.JsonNullValueFilter = {
  DbNull: Prisma.DbNull,
  JsonNull: Prisma.JsonNull,
  AnyNull: Prisma.AnyNull
};

exports.Prisma.NullsOrder = {
  first: 'first',
  last: 'last'
};
exports.Gender = exports.$Enums.Gender = {
  MALE: 'MALE',
  FEMALE: 'FEMALE',
  OTHER: 'OTHER'
};

exports.Goal = exports.$Enums.Goal = {
  WEIGHT_LOSS: 'WEIGHT_LOSS',
  MUSCLE_GAIN: 'MUSCLE_GAIN',
  MAINTENANCE: 'MAINTENANCE',
  ATHLETIC_PERFORMANCE: 'ATHLETIC_PERFORMANCE',
  RECOMPOSITION: 'RECOMPOSITION'
};

exports.ActivityLevel = exports.$Enums.ActivityLevel = {
  SEDENTARY: 'SEDENTARY',
  LIGHTLY_ACTIVE: 'LIGHTLY_ACTIVE',
  MODERATELY_ACTIVE: 'MODERATELY_ACTIVE',
  VERY_ACTIVE: 'VERY_ACTIVE',
  EXTREMELY_ACTIVE: 'EXTREMELY_ACTIVE'
};

exports.ExperienceLevel = exports.$Enums.ExperienceLevel = {
  BEGINNER: 'BEGINNER',
  INTERMEDIATE: 'INTERMEDIATE',
  ADVANCED: 'ADVANCED'
};

exports.SafetyScreeningStatus = exports.$Enums.SafetyScreeningStatus = {
  UNKNOWN: 'UNKNOWN',
  CLEARED: 'CLEARED',
  FOLLOW_UP_SUGGESTED: 'FOLLOW_UP_SUGGESTED'
};

exports.PTApplicationStatus = exports.$Enums.PTApplicationStatus = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  UNDER_REVIEW: 'UNDER_REVIEW',
  NEEDS_MORE_INFO: 'NEEDS_MORE_INFO',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED'
};

exports.ServiceMode = exports.$Enums.ServiceMode = {
  ONLINE: 'ONLINE',
  OFFLINE: 'OFFLINE',
  HYBRID: 'HYBRID'
};

exports.MediaGroupType = exports.$Enums.MediaGroupType = {
  IDENTITY: 'IDENTITY',
  CERTIFICATE: 'CERTIFICATE',
  PORTFOLIO: 'PORTFOLIO'
};

exports.ContractStatus = exports.$Enums.ContractStatus = {
  PENDING_REVIEW: 'PENDING_REVIEW',
  PENDING_SIGNATURE: 'PENDING_SIGNATURE',
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
  REJECTED: 'REJECTED'
};

exports.PackageType = exports.$Enums.PackageType = {
  PER_SESSION: 'PER_SESSION',
  PACKAGE: 'PACKAGE'
};

exports.SessionMode = exports.$Enums.SessionMode = {
  ONLINE: 'ONLINE',
  OFFLINE: 'OFFLINE',
  HYBRID: 'HYBRID'
};

exports.ContractSource = exports.$Enums.ContractSource = {
  INDEPENDENT: 'INDEPENDENT',
  GYM: 'GYM',
  MARKETPLACE: 'MARKETPLACE'
};

exports.TerminationReason = exports.$Enums.TerminationReason = {
  CLIENT_CANCELLED: 'CLIENT_CANCELLED',
  PT_BANNED: 'PT_BANNED',
  PT_CANCELLED: 'PT_CANCELLED',
  MUTUAL: 'MUTUAL',
  EXPIRED: 'EXPIRED',
  COMPLETED: 'COMPLETED',
  PT_REPEATED_NO_SHOW: 'PT_REPEATED_NO_SHOW',
  CLIENT_EXIT_DUE_TO_PT_RESTRICTION: 'CLIENT_EXIT_DUE_TO_PT_RESTRICTION',
  SERVICE_DISCONTINUED_BY_PLATFORM: 'SERVICE_DISCONTINUED_BY_PLATFORM'
};

exports.SessionStatus = exports.$Enums.SessionStatus = {
  REQUESTED: 'REQUESTED',
  CONFIRMED: 'CONFIRMED',
  PENDING_CLIENT_CONFIRMATION: 'PENDING_CLIENT_CONFIRMATION',
  DISPUTED: 'DISPUTED',
  PT_NO_SHOW_REPORTED: 'PT_NO_SHOW_REPORTED',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  NO_SHOW: 'NO_SHOW'
};

exports.SessionDisputeType = exports.$Enums.SessionDisputeType = {
  DELIVERY_DISPUTE: 'DELIVERY_DISPUTE',
  PT_NO_SHOW_CLAIM: 'PT_NO_SHOW_CLAIM',
  CLIENT_NO_SHOW_CLAIM: 'CLIENT_NO_SHOW_CLAIM'
};

exports.NotificationEventType = exports.$Enums.NotificationEventType = {
  CONTRACT_REQUESTED: 'CONTRACT_REQUESTED',
  CONTRACT_ACCEPTED: 'CONTRACT_ACCEPTED',
  CONTRACT_REJECTED: 'CONTRACT_REJECTED',
  CONTRACT_CANCELLED: 'CONTRACT_CANCELLED',
  SESSION_BOOKED: 'SESSION_BOOKED',
  SESSION_CONFIRMED: 'SESSION_CONFIRMED',
  SESSION_COMPLETED: 'SESSION_COMPLETED',
  SESSION_CANCELLED: 'SESSION_CANCELLED',
  SESSION_NO_SHOW_CLIENT: 'SESSION_NO_SHOW_CLIENT',
  SESSION_NO_SHOW_PT: 'SESSION_NO_SHOW_PT',
  SESSION_RESCHEDULE_REQUESTED: 'SESSION_RESCHEDULE_REQUESTED',
  SESSION_RESCHEDULE_ACCEPTED: 'SESSION_RESCHEDULE_ACCEPTED',
  SESSION_RESCHEDULE_REJECTED: 'SESSION_RESCHEDULE_REJECTED',
  SESSION_RESCHEDULE_EXPIRED: 'SESSION_RESCHEDULE_EXPIRED',
  WORKOUT_UPCOMING: 'WORKOUT_UPCOMING',
  WORKOUT_RESCHEDULED: 'WORKOUT_RESCHEDULED',
  WORKOUT_UNFINISHED: 'WORKOUT_UNFINISHED',
  TRAINING_PLAN_UPDATED: 'TRAINING_PLAN_UPDATED',
  NUTRITION_PLAN_READY: 'NUTRITION_PLAN_READY',
  PT_FEEDBACK_RECEIVED: 'PT_FEEDBACK_RECEIVED',
  CYCLE_REASSESSMENT_READY: 'CYCLE_REASSESSMENT_READY',
  GYM_COMPLAINT_RESOLVED: 'GYM_COMPLAINT_RESOLVED',
  GYM_BRANCH_CHANGES_REQUESTED: 'GYM_BRANCH_CHANGES_REQUESTED',
  SESSION_PENDING_CONFIRMATION: 'SESSION_PENDING_CONFIRMATION',
  SESSION_AUTO_CONFIRMED: 'SESSION_AUTO_CONFIRMED',
  SESSION_DISPUTED: 'SESSION_DISPUTED',
  SESSION_DISPUTE_RESOLVED: 'SESSION_DISPUTE_RESOLVED',
  SESSION_PT_NO_SHOW_REPORTED: 'SESSION_PT_NO_SHOW_REPORTED',
  CONTRACT_CANCELLED_PT_DEACTIVATED: 'CONTRACT_CANCELLED_PT_DEACTIVATED',
  REFUND_NEEDS_MANUAL_SETTLEMENT: 'REFUND_NEEDS_MANUAL_SETTLEMENT',
  PT_APPLICATION_REVIEWED: 'PT_APPLICATION_REVIEWED',
  CONTRACT_PAUSED_PT_SUSPENDED: 'CONTRACT_PAUSED_PT_SUSPENDED',
  CONTRACT_RESUMED_PT_REINSTATED: 'CONTRACT_RESUMED_PT_REINSTATED',
  PT_LISTING_APPROVED: 'PT_LISTING_APPROVED',
  PT_LISTING_REJECTED: 'PT_LISTING_REJECTED',
  PT_LISTING_CHANGES_REQUESTED: 'PT_LISTING_CHANGES_REQUESTED',
  PT_LISTING_INVALIDATED: 'PT_LISTING_INVALIDATED',
  GYM_LISTING_APPROVED: 'GYM_LISTING_APPROVED',
  GYM_LISTING_REJECTED: 'GYM_LISTING_REJECTED',
  GYM_LISTING_CHANGES_REQUESTED: 'GYM_LISTING_CHANGES_REQUESTED',
  GYM_LISTING_INVALIDATED: 'GYM_LISTING_INVALIDATED',
  GYM_AMENITY_PROPOSAL_REVIEWED: 'GYM_AMENITY_PROPOSAL_REVIEWED',
  PAYMENT_AUTO_REFUNDED: 'PAYMENT_AUTO_REFUNDED',
  GYM_PARTNER_APPLICATION_REJECTED: 'GYM_PARTNER_APPLICATION_REJECTED',
  DISPUTE_CASE_UPDATED: 'DISPUTE_CASE_UPDATED',
  GYM_COMPLAINT_CASE_OPENED: 'GYM_COMPLAINT_CASE_OPENED',
  GYM_COMPLAINT_CASE_MORE_INFO: 'GYM_COMPLAINT_CASE_MORE_INFO',
  GYM_COMPLAINT_CASE_SLA_WARNING: 'GYM_COMPLAINT_CASE_SLA_WARNING',
  GYM_COMPLAINT_CASE_SLA_OVERDUE: 'GYM_COMPLAINT_CASE_SLA_OVERDUE',
  GYM_COMPLAINT_CASE_APPEAL_FILED: 'GYM_COMPLAINT_CASE_APPEAL_FILED',
  GYM_COMPLAINT_CASE_RESOLVED: 'GYM_COMPLAINT_CASE_RESOLVED',
  WITHDRAWAL_AWAITING_SECOND_ADMIN: 'WITHDRAWAL_AWAITING_SECOND_ADMIN',
  WITHDRAWAL_APPROVED: 'WITHDRAWAL_APPROVED',
  WITHDRAWAL_PAID: 'WITHDRAWAL_PAID',
  WITHDRAWAL_REJECTED: 'WITHDRAWAL_REJECTED',
  GYM_BRANCH_SUSPENDED: 'GYM_BRANCH_SUSPENDED',
  GYM_BRANCH_SUSPENSION_LIFTED: 'GYM_BRANCH_SUSPENSION_LIFTED',
  GYM_BRANCH_TEMPORARILY_CLOSED: 'GYM_BRANCH_TEMPORARILY_CLOSED',
  GYM_BRANCH_REOPENED: 'GYM_BRANCH_REOPENED',
  PLAN_REVIEW_REQUESTED: 'PLAN_REVIEW_REQUESTED',
  PLAN_REVIEW_DECIDED: 'PLAN_REVIEW_DECIDED',
  GYM_CHECKIN_EXCEPTION_REQUESTED: 'GYM_CHECKIN_EXCEPTION_REQUESTED'
};

exports.NotificationEntityType = exports.$Enums.NotificationEntityType = {
  CONTRACT: 'CONTRACT',
  SESSION: 'SESSION',
  WORKOUT_SCHEDULE: 'WORKOUT_SCHEDULE',
  TRAINING_PROGRAM: 'TRAINING_PROGRAM',
  NUTRITION_PROGRAM: 'NUTRITION_PROGRAM',
  TRAINING_CYCLE: 'TRAINING_CYCLE',
  GYM_COMPLAINT: 'GYM_COMPLAINT',
  GYM_BRANCH: 'GYM_BRANCH',
  PT_APPLICATION: 'PT_APPLICATION',
  PT_LISTING: 'PT_LISTING',
  PAYMENT: 'PAYMENT',
  GYM_PARTNER_APPLICATION: 'GYM_PARTNER_APPLICATION',
  DISPUTE_CASE: 'DISPUTE_CASE',
  GYM_COMPLAINT_CASE: 'GYM_COMPLAINT_CASE',
  WITHDRAWAL_REQUEST: 'WITHDRAWAL_REQUEST',
  PLAN_REVIEW: 'PLAN_REVIEW'
};

exports.DayOfWeek = exports.$Enums.DayOfWeek = {
  MONDAY: 'MONDAY',
  TUESDAY: 'TUESDAY',
  WEDNESDAY: 'WEDNESDAY',
  THURSDAY: 'THURSDAY',
  FRIDAY: 'FRIDAY',
  SATURDAY: 'SATURDAY',
  SUNDAY: 'SUNDAY'
};

exports.RescheduleRequestedBy = exports.$Enums.RescheduleRequestedBy = {
  CLIENT: 'CLIENT',
  PT: 'PT'
};

exports.RescheduleStatus = exports.$Enums.RescheduleStatus = {
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED'
};

exports.AuditEntityType = exports.$Enums.AuditEntityType = {
  CONTRACT: 'CONTRACT',
  SESSION: 'SESSION',
  SERVICE_PACKAGE: 'SERVICE_PACKAGE',
  PT_PROFILE: 'PT_PROFILE',
  PT_LISTING: 'PT_LISTING'
};

exports.SessionSettlementKind = exports.$Enums.SessionSettlementKind = {
  PT_NO_SHOW_COMPENSATION: 'PT_NO_SHOW_COMPENSATION',
  SESSION_RELEASE: 'SESSION_RELEASE',
  CONTRACT_TERMINATION: 'CONTRACT_TERMINATION',
  PT_LATE_ARRIVAL_COMPENSATION: 'PT_LATE_ARRIVAL_COMPENSATION',
  UNRESOLVED_SESSION_RESOLUTION: 'UNRESOLVED_SESSION_RESOLUTION'
};

exports.SessionSettlementStatus = exports.$Enums.SessionSettlementStatus = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  SETTLED: 'SETTLED',
  FAILED: 'FAILED',
  UNCONFIRMED: 'UNCONFIRMED',
  NEEDS_HUMAN: 'NEEDS_HUMAN',
  CONFLICT: 'CONFLICT'
};

exports.PtRestrictionType = exports.$Enums.PtRestrictionType = {
  TEMPORARY_SUSPENSION: 'TEMPORARY_SUSPENSION',
  PERMANENT_BAN: 'PERMANENT_BAN'
};

exports.PtRestrictionReasonCategory = exports.$Enums.PtRestrictionReasonCategory = {
  COMPLAINT_REVIEW: 'COMPLAINT_REVIEW',
  CONDUCT_REVIEW: 'CONDUCT_REVIEW',
  PAYMENT_REVIEW: 'PAYMENT_REVIEW',
  DOCUMENT_VERIFICATION: 'DOCUMENT_VERIFICATION',
  ACCOUNT_SECURITY: 'ACCOUNT_SECURITY',
  OTHER: 'OTHER',
  UNSPECIFIED: 'UNSPECIFIED'
};

exports.PtRestrictionEndKind = exports.$Enums.PtRestrictionEndKind = {
  LIFTED: 'LIFTED',
  CONVERTED_TO_PERMANENT: 'CONVERTED_TO_PERMANENT',
  SCOPE_RAISED: 'SCOPE_RAISED',
  SCOPE_NARROWED: 'SCOPE_NARROWED',
  CONTRACT_ENDED: 'CONTRACT_ENDED'
};

exports.PtRestrictionScope = exports.$Enums.PtRestrictionScope = {
  ACCOUNT: 'ACCOUNT',
  CONTRACT: 'CONTRACT'
};

exports.PtListingRevisionStatus = exports.$Enums.PtListingRevisionStatus = {
  DRAFT: 'DRAFT',
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CHANGES_REQUESTED: 'CHANGES_REQUESTED',
  WITHDRAWN: 'WITHDRAWN',
  STALE: 'STALE'
};

exports.PtListingRevisionSource = exports.$Enums.PtListingRevisionSource = {
  OWNER: 'OWNER',
  ADMIN_DIRECT: 'ADMIN_DIRECT'
};

exports.PtPhysiquePhotoStatus = exports.$Enums.PtPhysiquePhotoStatus = {
  STAGED: 'STAGED',
  PUBLISHED: 'PUBLISHED',
  RETIRED: 'RETIRED',
  DISCARDED: 'DISCARDED'
};

exports.PtMediaUploadIntentStatus = exports.$Enums.PtMediaUploadIntentStatus = {
  PENDING: 'PENDING',
  CONFIRMING: 'CONFIRMING',
  CONFIRMED: 'CONFIRMED',
  REJECTED: 'REJECTED'
};

exports.DisputeCaseType = exports.$Enums.DisputeCaseType = {
  PT_DELIVERY: 'PT_DELIVERY',
  PT_CLIENT_NO_SHOW_CLAIM: 'PT_CLIENT_NO_SHOW_CLAIM',
  PT_NO_SHOW_CLAIM: 'PT_NO_SHOW_CLAIM',
  LEGACY_UNCLASSIFIED: 'LEGACY_UNCLASSIFIED'
};

exports.DisputeCaseStatus = exports.$Enums.DisputeCaseStatus = {
  INTAKE: 'INTAKE',
  COLLECTING: 'COLLECTING',
  AWAITING_PARTIES: 'AWAITING_PARTIES',
  ASSESSING: 'ASSESSING',
  TECH_RECONCILIATION: 'TECH_RECONCILIATION',
  FINDING_RECORDED: 'FINDING_RECORDED',
  POLICY_PENDING: 'POLICY_PENDING',
  PROPOSED: 'PROPOSED',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  DECISION_APPROVED: 'DECISION_APPROVED',
  REJECTED_INTAKE: 'REJECTED_INTAKE',
  CLOSED: 'CLOSED'
};

exports.DisputeCaseExecStatus = exports.$Enums.DisputeCaseExecStatus = {
  NOT_STARTED: 'NOT_STARTED',
  EXECUTING: 'EXECUTING',
  BUSINESS_DONE: 'BUSINESS_DONE',
  EXEC_BLOCKED: 'EXEC_BLOCKED',
  NEEDS_HUMAN: 'NEEDS_HUMAN'
};

exports.DisputeCasePolicyEligibilityResult = exports.$Enums.DisputeCasePolicyEligibilityResult = {
  ELIGIBLE_CURRENT_POLICY: 'ELIGIBLE_CURRENT_POLICY',
  EXCEPTION_APPLIES: 'EXCEPTION_APPLIES'
};

exports.DisputeCaseIssueKind = exports.$Enums.DisputeCaseIssueKind = {
  PT_LATE: 'PT_LATE'
};

exports.DisputeCaseIssueFinding = exports.$Enums.DisputeCaseIssueFinding = {
  LATE_CONFIRMED_BY_ROOM_DATA: 'LATE_CONFIRMED_BY_ROOM_DATA',
  LATE_CONTESTED: 'LATE_CONTESTED',
  NOT_LATE: 'NOT_LATE',
  UNDETERMINED: 'UNDETERMINED'
};

exports.DisputeCaseClaimantRole = exports.$Enums.DisputeCaseClaimantRole = {
  CLIENT: 'CLIENT',
  PT: 'PT',
  SYSTEM: 'SYSTEM'
};

exports.DisputeCaseProvenance = exports.$Enums.DisputeCaseProvenance = {
  SERVER_OBSERVED: 'SERVER_OBSERVED',
  USER_REPORTED_STORED: 'USER_REPORTED_STORED',
  DERIVED: 'DERIVED',
  EXTERNAL_DOCUMENT: 'EXTERNAL_DOCUMENT',
  TECH_GAP: 'TECH_GAP',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
  ADMIN_RECEIVED_ON_BEHALF: 'ADMIN_RECEIVED_ON_BEHALF',
  LEGACY_FIELD: 'LEGACY_FIELD',
  SELF_REPORTED_SERVER_RECORDED: 'SELF_REPORTED_SERVER_RECORDED',
  STAFF_ATTESTED_SERVER_RECORDED: 'STAFF_ATTESTED_SERVER_RECORDED'
};

exports.DisputeCaseCaptureStatus = exports.$Enums.DisputeCaseCaptureStatus = {
  OK: 'OK',
  UNAVAILABLE: 'UNAVAILABLE',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
  TECH_GAP_SUSPECTED: 'TECH_GAP_SUSPECTED'
};

exports.DisputeCaseSensitivity = exports.$Enums.DisputeCaseSensitivity = {
  NORMAL: 'NORMAL',
  SENSITIVE: 'SENSITIVE',
  RESTRICTED: 'RESTRICTED'
};

exports.DisputeCaseVerificationStatus = exports.$Enums.DisputeCaseVerificationStatus = {
  CLIENT_CLAIMED_UNVERIFIED: 'CLIENT_CLAIMED_UNVERIFIED',
  SERVER_VERIFIED: 'SERVER_VERIFIED',
  NOT_APPLICABLE: 'NOT_APPLICABLE'
};

exports.DisputeCasePartyRole = exports.$Enums.DisputeCasePartyRole = {
  CLIENT: 'CLIENT',
  PT: 'PT',
  ADMIN_ON_BEHALF: 'ADMIN_ON_BEHALF'
};

exports.DisputeCaseShareRole = exports.$Enums.DisputeCaseShareRole = {
  CLIENT: 'CLIENT',
  PT: 'PT'
};

exports.DisputeCaseAssessmentResult = exports.$Enums.DisputeCaseAssessmentResult = {
  ESTABLISHED: 'ESTABLISHED',
  NOT_ESTABLISHED: 'NOT_ESTABLISHED',
  REFUTED: 'REFUTED'
};

exports.DisputeCaseFindingKind = exports.$Enums.DisputeCaseFindingKind = {
  VERIFIED_DELIVERED: 'VERIFIED_DELIVERED',
  VERIFIED_CLIENT_ABSENT: 'VERIFIED_CLIENT_ABSENT',
  VERIFIED_PT_ABSENT: 'VERIFIED_PT_ABSENT',
  VERIFIED_NOT_DELIVERED_NO_FAULT: 'VERIFIED_NOT_DELIVERED_NO_FAULT',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  NOT_A_DISPUTE: 'NOT_A_DISPUTE'
};

exports.DisputeCaseOutcome = exports.$Enums.DisputeCaseOutcome = {
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  PT_NO_SHOW_CONFIRMED: 'PT_NO_SHOW_CONFIRMED'
};

exports.DisputeCaseApprovalResult = exports.$Enums.DisputeCaseApprovalResult = {
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED'
};

exports.DisputeCaseAccessAction = exports.$Enums.DisputeCaseAccessAction = {
  VIEW_CASE: 'VIEW_CASE',
  VIEW_EVIDENCE: 'VIEW_EVIDENCE'
};

exports.DisputeCaseExecutionState = exports.$Enums.DisputeCaseExecutionState = {
  STARTED: 'STARTED',
  BUSINESS_DONE: 'BUSINESS_DONE',
  BLOCKED: 'BLOCKED',
  NEEDS_HUMAN: 'NEEDS_HUMAN'
};

exports.LateOpenReconciliationOutcome = exports.$Enums.LateOpenReconciliationOutcome = {
  EXECUTED: 'EXECUTED',
  REJECTED: 'REJECTED'
};

exports.PtDiscoveryEpochStatus = exports.$Enums.PtDiscoveryEpochStatus = {
  BUILDING: 'BUILDING',
  READY: 'READY'
};

exports.Prisma.ModelName = {
  UserProfile: 'UserProfile',
  PTApplication: 'PTApplication',
  PTApplicationCertificate: 'PTApplicationCertificate',
  PTApplicationMedia: 'PTApplicationMedia',
  Contract: 'Contract',
  Session: 'Session',
  SessionReview: 'SessionReview',
  ClientReview: 'ClientReview',
  Notification: 'Notification',
  NotificationPreference: 'NotificationPreference',
  PushDevice: 'PushDevice',
  PTAvailability: 'PTAvailability',
  PTScheduleException: 'PTScheduleException',
  VietnamProvince: 'VietnamProvince',
  VietnamWard: 'VietnamWard',
  VietnamWardGeo: 'VietnamWardGeo',
  PTTrainingLocation: 'PTTrainingLocation',
  PTServicePackage: 'PTServicePackage',
  SessionRescheduleRequest: 'SessionRescheduleRequest',
  InBodyEntry: 'InBodyEntry',
  AuditLog: 'AuditLog',
  SessionSettlement: 'SessionSettlement',
  ClientJourney: 'ClientJourney',
  AgentContractDraft: 'AgentContractDraft',
  UserPreference: 'UserPreference',
  PtRestriction: 'PtRestriction',
  PtRestrictionContractExtension: 'PtRestrictionContractExtension',
  PtListingRevision: 'PtListingRevision',
  PtPhysiquePhoto: 'PtPhysiquePhoto',
  PtMediaUploadIntent: 'PtMediaUploadIntent',
  ClientCompatEvent: 'ClientCompatEvent',
  PtTermsAcceptance: 'PtTermsAcceptance',
  DisputeCase: 'DisputeCase',
  DisputePolicyReviewEvent: 'DisputePolicyReviewEvent',
  DisputeCasePolicyEligibilityReview: 'DisputeCasePolicyEligibilityReview',
  DisputeCaseIssue: 'DisputeCaseIssue',
  DisputeCaseClaim: 'DisputeCaseClaim',
  DisputeCaseEvidence: 'DisputeCaseEvidence',
  DisputeCaseStatement: 'DisputeCaseStatement',
  DisputeCaseShare: 'DisputeCaseShare',
  DisputeCaseAssessment: 'DisputeCaseAssessment',
  DisputeCaseFinding: 'DisputeCaseFinding',
  DisputeCaseProposal: 'DisputeCaseProposal',
  DisputeCaseApproval: 'DisputeCaseApproval',
  DisputeCaseEvent: 'DisputeCaseEvent',
  DisputeCaseAccessLog: 'DisputeCaseAccessLog',
  DisputeCaseExecution: 'DisputeCaseExecution',
  LateOpenReconciliation: 'LateOpenReconciliation',
  LateOpenReconciliationEvent: 'LateOpenReconciliationEvent',
  LateOpenRecovery: 'LateOpenRecovery',
  D65bResolution: 'D65bResolution',
  D65bResolutionEvent: 'D65bResolutionEvent',
  DisputeCasePartyNotice: 'DisputeCasePartyNotice',
  DisputeCaseDeadline: 'DisputeCaseDeadline',
  DisputeCaseAgreement: 'DisputeCaseAgreement',
  DisputeCaseAgreementConfirmation: 'DisputeCaseAgreementConfirmation',
  DisputeCaseAppeal: 'DisputeCaseAppeal',
  DisputeCaseAppealConsequence: 'DisputeCaseAppealConsequence',
  DisputeCaseQuotaCorrection: 'DisputeCaseQuotaCorrection',
  DisputeHeldMoneyReview: 'DisputeHeldMoneyReview',
  DisputeHeldMoneyDecision: 'DisputeHeldMoneyDecision',
  DisputeCaseDecisionReplacement: 'DisputeCaseDecisionReplacement',
  PtDiscoveryEpoch: 'PtDiscoveryEpoch',
  PtDiscoveryStat: 'PtDiscoveryStat'
};

/**
 * This is a stub Prisma Client that will error at runtime if called.
 */
class PrismaClient {
  constructor() {
    return new Proxy(this, {
      get(target, prop) {
        let message
        const runtime = getRuntime()
        if (runtime.isEdge) {
          message = `PrismaClient is not configured to run in ${runtime.prettyName}. In order to run Prisma Client on edge runtime, either:
- Use Prisma Accelerate: https://pris.ly/d/accelerate
- Use Driver Adapters: https://pris.ly/d/driver-adapters
`;
        } else {
          message = 'PrismaClient is unable to run in this browser environment, or has been bundled for the browser (running in `' + runtime.prettyName + '`).'
        }
        
        message += `
If this is unexpected, please open an issue: https://pris.ly/prisma-prisma-bug-report`

        throw new Error(message)
      }
    })
  }
}

exports.PrismaClient = PrismaClient

Object.assign(exports, Prisma)
